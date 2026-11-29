/**
 * eefi/spot.ts — RFC-054 v1 bilateral verified spot exchange (pure core).
 *
 * This is the deterministic protocol core: signed quote acceptance, exclusive
 * reservation checks, the atomic two-leg state machine, evidence gating and
 * claim/refund rules. It performs no money movement, no HTLC construction and
 * no chain access; the Omnia/edge/kissvm layers execute what this validates.
 *
 * Invariants (RFC-054 §6):
 *  - both legs settle or neither does; a claim on one leg after the other has
 *    refunded is surfaced as PARTIAL_SETTLEMENT;
 *  - accounting/claim decisions require verified evidence, never a prepared or
 *    broadcast transaction;
 *  - a quote is executable only before its deadline and only for the bound
 *    counterparties/domain;
 *  - reservations are quote-bound, exclusive and expiring.
 */

import { hashCanonical } from '@totemsdk/core';
import { eefiMarketQuoteDigest } from './digests.js';
import { validateMarketAgreement } from './validate.js';
import type {
  EefiAtomAmount,
  EefiHex,
  EefiMarketAgreement,
} from './types.js';

export type EefiSpotLeg = 'base' | 'quote';

export type EefiSpotErrorCode =
  | 'QUOTE_EXPIRED'
  | 'QUOTE_TAMPERED'
  | 'DOMAIN_MISMATCH'
  | 'TAKER_MISMATCH'
  | 'SIGNATURE_MISMATCH'
  | 'NONCE_REPLAY'
  | 'RESERVATION_CONFLICT'
  | 'RESERVATION_EXPIRED'
  | 'RESERVATION_MISMATCH'
  | 'EVIDENCE_MISSING'
  | 'PARTIAL_SETTLEMENT'
  | 'WRONG_SECRET'
  | 'TIMELOCK_EXPIRED'
  | 'TIMELOCK_NOT_REACHED'
  | 'WRONG_AMOUNT'
  | 'INVALID_TRANSITION';

export class EefiSpotError extends Error {
  readonly code: EefiSpotErrorCode;

  constructor(code: EefiSpotErrorCode, message: string) {
    super(`eefi-spot: ${message}`);
    this.name = 'EefiSpotError';
    this.code = code;
  }
}

export interface EefiSpotAcceptanceV1 {
  version: 'eefi-spot-acceptance/v1';
  quoteId: EefiHex;
  /** Taker's co-signature over the signed edge negotiation digest. */
  signatureRef: EefiHex;
  takerId: string;
  domain: string;
  acceptedAtBlock: string;
}

export interface EefiSpotReservationV1 {
  version: 'eefi-spot-reservation/v1';
  reservationId: string;
  quoteId: EefiHex;
  partyId: string;
  assetId: EefiHex;
  amountAtoms: EefiAtomAmount;
  expiresAtBlock: string;
  status: 'active' | 'released' | 'consumed' | 'expired';
}

/** Explicit leg amounts derived from the quote by the caller. */
export interface EefiSpotTermsV1 {
  version: 'eefi-spot-terms/v1';
  quoteId: EefiHex;
  domain: string;
  makerId: string;
  takerId: string;
  baseAssetId: EefiHex;
  quoteAssetId: EefiHex;
  baseAmountAtoms: EefiAtomAmount;
  quoteAmountAtoms: EefiAtomAmount;
  /** Optional fee charged in quote atoms. */
  feeAtoms?: EefiAtomAmount;
}

export type EefiSpotEvidenceState =
  | 'prepared'
  | 'authorized'
  | 'broadcast'
  | 'confirmed'
  | 'offchain-final'
  | 'reconciled';

export interface EefiSpotEvidenceV1 {
  readonly state: EefiSpotEvidenceState;
  readonly txId?: string;
  readonly blockHeight?: string;
  readonly proofRef?: string;
}

export interface EefiSpotLegStateV1 {
  readonly leg: EefiSpotLeg;
  readonly assetId: EefiHex;
  readonly amountAtoms: EefiAtomAmount;
  readonly timelockBlock: string;
  readonly status: 'unlocked' | 'locked' | 'claimed' | 'refunded';
  readonly evidence?: EefiSpotEvidenceV1;
}

export interface EefiSpotSwapV1 {
  readonly version: 'eefi-spot-swap/v1';
  readonly swapId: string;
  readonly quoteId: EefiHex;
  readonly domain: string;
  readonly makerId: string;
  readonly takerId: string;
  /** SHA3 commitment to the taker's secret (see `eefiSpotHashlock`). */
  readonly hashlock: EefiHex;
  readonly status:
    | 'reserved'
    | 'locked'
    | 'claimed'
    | 'refunded'
    | 'reconciled'
    | 'failed';
  readonly baseLeg: EefiSpotLegStateV1;
  readonly quoteLeg: EefiSpotLegStateV1;
  readonly reservationIds: readonly string[];
  readonly failure?: { readonly code: EefiSpotErrorCode; readonly detail?: string };
}

export type EefiSpotEvent =
  | { readonly type: 'lock'; readonly leg: EefiSpotLeg }
  | {
      readonly type: 'claim';
      readonly leg: EefiSpotLeg;
      readonly secret: EefiHex;
      readonly evidence: EefiSpotEvidenceV1;
    }
  | {
      readonly type: 'refund';
      readonly leg: EefiSpotLeg;
      readonly evidence: EefiSpotEvidenceV1;
    }
  | { readonly type: 'reconcile'; readonly evidence: EefiSpotEvidenceV1 }
  | { readonly type: 'fail'; readonly code: EefiSpotErrorCode; readonly detail?: string };

const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const ATOM = /^(0|[1-9][0-9]*)$/;

/** Domain-separated SHA3-256 commitment used as the shared HTLC hashlock. */
export function eefiSpotHashlock(secret: EefiHex): EefiHex {
  if (!HEX32.test(secret)) throw new EefiSpotError('WRONG_SECRET', 'secret must be 0x-prefixed 32-byte hex');
  return '0x' + hashCanonical('eefi:spot:hashlock:v1', { secret });
}

export function createEefiSpotAcceptance(
  quote: EefiMarketAgreement,
  params: { takerId: string; domain: string; signatureRef: EefiHex; acceptedAtBlock: string },
): EefiSpotAcceptanceV1 {
  validateQuote(quote);
  if (params.domain !== quote.domain) {
    throw new EefiSpotError('DOMAIN_MISMATCH', `acceptance domain '${params.domain}' does not match quote '${quote.domain}'`);
  }
  if (params.takerId !== quote.takerId) {
    throw new EefiSpotError('TAKER_MISMATCH', `acceptance taker '${params.takerId}' does not match quote '${quote.takerId}'`);
  }
  if (!HEX32.test(params.signatureRef) || params.signatureRef !== quote.signatureRef) {
    throw new EefiSpotError('SIGNATURE_MISMATCH', 'acceptance signatureRef must equal the signed quote digest');
  }
  if (big(params.acceptedAtBlock) > big(quote.deadlineBlock)) {
    throw new EefiSpotError('QUOTE_EXPIRED', `quote expired at block ${quote.deadlineBlock}`);
  }
  return {
    version: 'eefi-spot-acceptance/v1',
    quoteId: quote.quoteId,
    signatureRef: params.signatureRef,
    takerId: params.takerId,
    domain: params.domain,
    acceptedAtBlock: params.acceptedAtBlock,
  };
}

export function createEefiSpotReservation(
  quote: EefiMarketAgreement,
  params: {
    reservationId: string;
    partyId: string;
    assetId: EefiHex;
    amountAtoms: EefiAtomAmount;
    expiresAtBlock: string;
  },
): EefiSpotReservationV1 {
  validateQuote(quote);
  if (params.partyId !== quote.makerId && params.partyId !== quote.takerId) {
    throw new EefiSpotError('RESERVATION_MISMATCH', `party '${params.partyId}' is not on the quote`);
  }
  if (!ATOM.test(params.amountAtoms) || BigInt(params.amountAtoms) <= 0n) {
    throw new EefiSpotError('WRONG_AMOUNT', 'reservation amount must be a positive integer atom string');
  }
  return {
    version: 'eefi-spot-reservation/v1',
    reservationId: params.reservationId,
    quoteId: quote.quoteId,
    partyId: params.partyId,
    assetId: params.assetId,
    amountAtoms: params.amountAtoms,
    expiresAtBlock: params.expiresAtBlock,
    status: 'active',
  };
}

export function createEefiSpotSwap(params: {
  quote: EefiMarketAgreement;
  acceptance: EefiSpotAcceptanceV1;
  terms: EefiSpotTermsV1;
  reservations: readonly EefiSpotReservationV1[];
  hashlock: EefiHex;
  baseTimelockBlock: string;
  quoteTimelockBlock: string;
  currentBlock: string;
}): EefiSpotSwapV1 {
  const { quote, acceptance, terms, reservations, hashlock } = params;
  validateQuote(quote);
  validateAcceptance(quote, acceptance);
  validateTerms(quote, terms);

  if (!HEX32.test(hashlock)) {
    throw new EefiSpotError('WRONG_SECRET', 'hashlock must be 0x-prefixed 32-byte hex');
  }
  const now = big(params.currentBlock);
  if (now > big(quote.deadlineBlock)) {
    throw new EefiSpotError('QUOTE_EXPIRED', `quote expired at block ${quote.deadlineBlock}`);
  }
  if (big(params.baseTimelockBlock) <= now || big(params.quoteTimelockBlock) <= now) {
    throw new EefiSpotError('TIMELOCK_NOT_REACHED', 'leg timelocks must be in the future');
  }

  const makerGivesBase = quote.side === 'sell';
  const makerAsset = makerGivesBase ? quote.baseAssetId : quote.quoteAssetId;
  const makerAmount = makerGivesBase ? terms.baseAmountAtoms : terms.quoteAmountAtoms;
  const takerAsset = makerGivesBase ? quote.quoteAssetId : quote.baseAssetId;
  const takerAmount = makerGivesBase ? terms.quoteAmountAtoms : terms.baseAmountAtoms;

  const expected = [
    { partyId: quote.makerId, assetId: makerAsset, amountAtoms: makerAmount },
    { partyId: quote.takerId, assetId: takerAsset, amountAtoms: takerAmount },
  ];
  validateReservations(quote, reservations, expected, now);

  const baseLeg: EefiSpotLegStateV1 = {
    leg: 'base',
    assetId: quote.baseAssetId,
    amountAtoms: terms.baseAmountAtoms,
    timelockBlock: params.baseTimelockBlock,
    status: 'unlocked',
  };
  const quoteLeg: EefiSpotLegStateV1 = {
    leg: 'quote',
    assetId: quote.quoteAssetId,
    amountAtoms: terms.quoteAmountAtoms,
    timelockBlock: params.quoteTimelockBlock,
    status: 'unlocked',
  };

  return {
    version: 'eefi-spot-swap/v1',
    swapId: `spot:${quote.quoteId}:${quote.nonce}`,
    quoteId: quote.quoteId,
    domain: quote.domain,
    makerId: quote.makerId,
    takerId: quote.takerId,
    hashlock,
    status: 'reserved',
    baseLeg,
    quoteLeg,
    reservationIds: reservations.map((reservation) => reservation.reservationId),
  };
}

/** Apply one protocol event and return the next immutable swap state. */
export function applyEefiSpotEvent(
  state: EefiSpotSwapV1,
  event: EefiSpotEvent,
  currentBlock: string,
): EefiSpotSwapV1 {
  if (state.status === 'reconciled' || state.status === 'failed') return state;
  const now = big(currentBlock);

  switch (event.type) {
    case 'lock': {
      const next = withLeg(state, event.leg, (leg) => {
        if (leg.status !== 'unlocked') {
          throw new EefiSpotError('INVALID_TRANSITION', `${event.leg} leg is already ${leg.status}`);
        }
        return { ...leg, status: 'locked' };
      });
      // The swap becomes 'locked' once both legs are locked; one locked leg
      // alone is not an atomic swap yet.
      const bothLocked = next.baseLeg.status === 'locked' && next.quoteLeg.status === 'locked';
      return bothLocked ? { ...next, status: 'locked' } : next;
    }

    case 'claim':
      return claimLeg(state, event, now);

    case 'refund':
      return refundLeg(state, event, now);

    case 'reconcile':
      requireEvidence(event.evidence, 'reconcile');
      if (state.baseLeg.status !== state.quoteLeg.status) {
        throw new EefiSpotError(
          'PARTIAL_SETTLEMENT',
          `cannot reconcile mixed outcomes (base ${state.baseLeg.status}, quote ${state.quoteLeg.status})`,
        );
      }
      if (state.baseLeg.status !== 'claimed' && state.baseLeg.status !== 'refunded') {
        throw new EefiSpotError('INVALID_TRANSITION', 'both legs must be terminal before reconciliation');
      }
      return {
        ...state,
        status: 'reconciled',
        baseLeg: { ...state.baseLeg, evidence: event.evidence },
        quoteLeg: { ...state.quoteLeg, evidence: event.evidence },
      };

    case 'fail':
      if (state.baseLeg.status !== 'unlocked' || state.quoteLeg.status !== 'unlocked') {
        throw new EefiSpotError('INVALID_TRANSITION', 'cannot fail after a leg has locked');
      }
      return { ...state, status: 'failed', failure: { code: event.code, ...(event.detail !== undefined ? { detail: event.detail } : {}) } };

    default:
      throw new EefiSpotError('INVALID_TRANSITION', `unknown event ${String((event as { type?: unknown }).type)}`);
  }
}

function claimLeg(
  state: EefiSpotSwapV1,
  event: Extract<EefiSpotEvent, { type: 'claim' }>,
  now: bigint,
): EefiSpotSwapV1 {
  const leg = legOf(state, event.leg);
  if (leg.status !== 'locked') {
    throw new EefiSpotError('INVALID_TRANSITION', `${event.leg} leg must be locked before claim`);
  }
  if (now >= big(leg.timelockBlock)) {
    throw new EefiSpotError('TIMELOCK_EXPIRED', `${event.leg} leg timelock ${leg.timelockBlock} has passed`);
  }
  if (eefiSpotHashlock(event.secret) !== state.hashlock) {
    throw new EefiSpotError('WRONG_SECRET', 'secret does not match the shared hashlock');
  }
  requireEvidence(event.evidence, 'claim');
  const other = event.leg === 'base' ? state.quoteLeg : state.baseLeg;
  if (other.status === 'refunded') {
    throw new EefiSpotError('PARTIAL_SETTLEMENT', 'one leg refunded before the other was claimed');
  }
  const next = withLeg(state, event.leg, (current) => ({
    ...current,
    status: 'claimed',
    evidence: event.evidence,
  }));
  const bothClaimed = next.baseLeg.status === 'claimed' && next.quoteLeg.status === 'claimed';
  return { ...next, status: bothClaimed ? 'claimed' : 'locked' };
}

function refundLeg(
  state: EefiSpotSwapV1,
  event: Extract<EefiSpotEvent, { type: 'refund' }>,
  now: bigint,
): EefiSpotSwapV1 {
  const leg = legOf(state, event.leg);
  if (leg.status !== 'locked') {
    throw new EefiSpotError('INVALID_TRANSITION', `${event.leg} leg must be locked before refund`);
  }
  if (now < big(leg.timelockBlock)) {
    throw new EefiSpotError('TIMELOCK_NOT_REACHED', `${event.leg} leg timelock ${leg.timelockBlock} has not passed`);
  }
  requireEvidence(event.evidence, 'refund');
  const other = event.leg === 'base' ? state.quoteLeg : state.baseLeg;
  if (other.status === 'claimed') {
    throw new EefiSpotError('PARTIAL_SETTLEMENT', 'one leg was claimed before the other refunded');
  }
  const next = withLeg(state, event.leg, (current) => ({
    ...current,
    status: 'refunded',
    evidence: event.evidence,
  }));
  const bothRefunded = next.baseLeg.status === 'refunded' && next.quoteLeg.status === 'refunded';
  return { ...next, status: bothRefunded ? 'refunded' : 'locked' };
}

function withLeg(
  state: EefiSpotSwapV1,
  leg: EefiSpotLeg,
  update: (current: EefiSpotLegStateV1) => EefiSpotLegStateV1,
): EefiSpotSwapV1 {
  if (leg === 'base') return { ...state, baseLeg: update(state.baseLeg) };
  return { ...state, quoteLeg: update(state.quoteLeg) };
}

function legOf(state: EefiSpotSwapV1, leg: EefiSpotLeg): EefiSpotLegStateV1 {
  return leg === 'base' ? state.baseLeg : state.quoteLeg;
}

function validateQuote(quote: EefiMarketAgreement): void {
  try {
    validateMarketAgreement(quote);
  } catch (error) {
    throw new EefiSpotError('QUOTE_TAMPERED', error instanceof Error ? error.message : String(error));
  }
  if (quote.quoteId !== eefiMarketQuoteDigest(quote)) {
    throw new EefiSpotError('QUOTE_TAMPERED', 'quoteId does not match the canonical quote digest');
  }
}

function validateAcceptance(quote: EefiMarketAgreement, acceptance: EefiSpotAcceptanceV1): void {
  if (acceptance.version !== 'eefi-spot-acceptance/v1') {
    throw new EefiSpotError('INVALID_TRANSITION', 'unsupported acceptance version');
  }
  if (acceptance.quoteId !== quote.quoteId) {
    throw new EefiSpotError('QUOTE_TAMPERED', 'acceptance quoteId does not match the quote');
  }
  if (acceptance.signatureRef !== quote.signatureRef) {
    throw new EefiSpotError('SIGNATURE_MISMATCH', 'acceptance signatureRef does not match the quote');
  }
  if (acceptance.domain !== quote.domain) {
    throw new EefiSpotError('DOMAIN_MISMATCH', 'acceptance domain does not match the quote');
  }
  if (acceptance.takerId !== quote.takerId) {
    throw new EefiSpotError('TAKER_MISMATCH', 'acceptance taker does not match the quote');
  }
  if (big(acceptance.acceptedAtBlock) > big(quote.deadlineBlock)) {
    throw new EefiSpotError('QUOTE_EXPIRED', 'acceptance is after the quote deadline');
  }
}

function validateTerms(quote: EefiMarketAgreement, terms: EefiSpotTermsV1): void {
  if (terms.version !== 'eefi-spot-terms/v1') {
    throw new EefiSpotError('INVALID_TRANSITION', 'unsupported terms version');
  }
  if (terms.quoteId !== quote.quoteId) {
    throw new EefiSpotError('QUOTE_TAMPERED', 'terms quoteId does not match the quote');
  }
  for (const [label, actual, expected] of [
    ['domain', terms.domain, quote.domain],
    ['makerId', terms.makerId, quote.makerId],
    ['takerId', terms.takerId, quote.takerId],
    ['baseAssetId', terms.baseAssetId, quote.baseAssetId],
    ['quoteAssetId', terms.quoteAssetId, quote.quoteAssetId],
  ] as const) {
    if (actual !== expected) {
      throw new EefiSpotError('WRONG_AMOUNT', `terms ${label} does not match the quote`);
    }
  }
  if (!ATOM.test(terms.baseAmountAtoms) || !ATOM.test(terms.quoteAmountAtoms)) {
    throw new EefiSpotError('WRONG_AMOUNT', 'leg amounts must be integer atom strings');
  }
  const base = BigInt(terms.baseAmountAtoms);
  const quoteAmount = BigInt(terms.quoteAmountAtoms);
  if (base <= 0n || quoteAmount <= 0n) {
    throw new EefiSpotError('WRONG_AMOUNT', 'leg amounts must be positive');
  }
  if (quote.exactIn !== undefined && base !== BigInt(quote.exactIn) && quoteAmount !== BigInt(quote.exactIn)) {
    throw new EefiSpotError('WRONG_AMOUNT', 'exactIn is satisfied by neither leg');
  }
  if (quote.exactOut !== undefined && base !== BigInt(quote.exactOut) && quoteAmount !== BigInt(quote.exactOut)) {
    throw new EefiSpotError('WRONG_AMOUNT', 'exactOut is satisfied by neither leg');
  }
  const expectedQuote =
    (base * BigInt(quote.priceAtoms)) / 10n ** BigInt(quote.baseScale);
  const tolerance = BigInt(quote.maxSlippageBps ?? 0);
  const delta = expectedQuote > quoteAmount ? expectedQuote - quoteAmount : quoteAmount - expectedQuote;
  if (delta * 10_000n > expectedQuote * tolerance) {
    throw new EefiSpotError('WRONG_AMOUNT', 'quote amount is outside the quoted price/slippage');
  }
  if (terms.feeAtoms !== undefined) {
    if (!ATOM.test(terms.feeAtoms)) throw new EefiSpotError('WRONG_AMOUNT', 'fee must be an atom string');
    const maxFee = (quoteAmount * BigInt(quote.feesBps)) / 10_000n;
    if (BigInt(terms.feeAtoms) > maxFee) {
      throw new EefiSpotError('WRONG_AMOUNT', 'fee exceeds the quoted fee cap');
    }
  }
}

function validateReservations(
  quote: EefiMarketAgreement,
  reservations: readonly EefiSpotReservationV1[],
  expected: readonly { partyId: string; assetId: EefiHex; amountAtoms: EefiAtomAmount }[],
  now: bigint,
): void {
  if (reservations.length !== 2) {
    throw new EefiSpotError('RESERVATION_CONFLICT', 'exactly two reservations are required');
  }
  const seen = new Set<string>();
  for (const reservation of reservations) {
    if (reservation.version !== 'eefi-spot-reservation/v1') {
      throw new EefiSpotError('INVALID_TRANSITION', 'unsupported reservation version');
    }
    if (reservation.quoteId !== quote.quoteId) {
      throw new EefiSpotError('RESERVATION_MISMATCH', 'reservation is not bound to this quote');
    }
    if (reservation.status !== 'active') {
      throw new EefiSpotError('RESERVATION_CONFLICT', `reservation ${reservation.reservationId} is ${reservation.status}`);
    }
    if (now >= big(reservation.expiresAtBlock)) {
      throw new EefiSpotError('RESERVATION_EXPIRED', `reservation ${reservation.reservationId} expired`);
    }
    const key = `${reservation.partyId}:${reservation.assetId}`;
    if (seen.has(key)) {
      throw new EefiSpotError('RESERVATION_CONFLICT', 'duplicate reservation for the same party/asset');
    }
    seen.add(key);
    const match = expected.find((entry) => entry.partyId === reservation.partyId);
    if (!match || match.assetId !== reservation.assetId || match.amountAtoms !== reservation.amountAtoms) {
      throw new EefiSpotError(
        'RESERVATION_MISMATCH',
        `reservation ${reservation.reservationId} does not cover the required party/asset/amount`,
      );
    }
  }
  for (const entry of expected) {
    const found = reservations.some((reservation) => reservation.partyId === entry.partyId);
    if (!found) {
      throw new EefiSpotError('RESERVATION_CONFLICT', `missing reservation for ${entry.partyId}`);
    }
  }
}

function requireEvidence(evidence: EefiSpotEvidenceV1 | undefined, action: string): void {
  if (!evidence) {
    throw new EefiSpotError('EVIDENCE_MISSING', `${action} requires verified settlement evidence`);
  }
  if (evidence.state === 'prepared' || evidence.state === 'authorized' || evidence.state === 'broadcast') {
    throw new EefiSpotError(
      'EVIDENCE_MISSING',
      `${action} cannot use '${evidence.state}' evidence; wait for confirmed, offchain-final or reconciled`,
    );
  }
}

function big(value: string): bigint {
  if (!ATOM.test(value)) {
    throw new EefiSpotError('WRONG_AMOUNT', `expected a non-negative integer string, got '${value}'`);
  }
  return BigInt(value);
}
