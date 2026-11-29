/**
 * RFC-054 v1 — bilateral verified spot exchange core.
 *
 * Proves quote binding, reservation exclusivity/expiry, the atomic two-leg
 * state machine, evidence gating and claim/refund mutual exclusion. No money
 * moves here; the Omnia/edge/kissvm layers execute what this validates.
 */

import {
  EefiSpotError,
  applyEefiSpotEvent,
  createEefiSpotAcceptance,
  createEefiSpotReservation,
  createEefiSpotSwap,
  eefiMarketQuoteDigest,
  eefiSpotHashlock,
  type EefiMarketAgreement,
  type EefiSpotAcceptanceV1,
  type EefiSpotReservationV1,
  type EefiSpotSwapV1,
  type EefiSpotTermsV1,
} from '../index.js';

const h = (byte: string): string => '0x' + byte.repeat(32);
const secret = h('11');
const hashlock = eefiSpotHashlock(secret);

function quote(overrides: Partial<EefiMarketAgreement> = {}): EefiMarketAgreement {
  const agreement: EefiMarketAgreement = {
    version: 'eefi-market/v1',
    quoteId: h('00'),
    nonce: 'nonce-1',
    side: 'buy',
    baseAssetId: h('aa'),
    quoteAssetId: '0x00',
    baseScale: 0,
    quoteScale: 0,
    exactIn: '100',
    priceAtoms: '2',
    feesBps: 25,
    venue: 'reserve:1',
    deadlineBlock: '500',
    makerId: 'maker',
    takerId: 'taker',
    domain: 'minima:test',
    signatureRef: h('bb'),
    ...overrides,
  };
  agreement.quoteId = eefiMarketQuoteDigest(agreement);
  return agreement;
}

function acceptance(q: EefiMarketAgreement): EefiSpotAcceptanceV1 {
  return createEefiSpotAcceptance(q, {
    takerId: 'taker',
    domain: 'minima:test',
    signatureRef: q.signatureRef,
    acceptedAtBlock: '100',
  });
}

const terms: EefiSpotTermsV1 = {
  version: 'eefi-spot-terms/v1',
  quoteId: '',
  domain: 'minima:test',
  makerId: 'maker',
  takerId: 'taker',
  baseAssetId: h('aa'),
  quoteAssetId: '0x00',
  baseAmountAtoms: '100',
  quoteAmountAtoms: '200',
};

function makeTerms(q: EefiMarketAgreement): EefiSpotTermsV1 {
  return { ...terms, quoteId: q.quoteId };
}

function reservations(q: EefiMarketAgreement): EefiSpotReservationV1[] {
  return [
    createEefiSpotReservation(q, {
      reservationId: 'res-maker',
      partyId: 'maker',
      assetId: '0x00',
      amountAtoms: '200',
      expiresAtBlock: '400',
    }),
    createEefiSpotReservation(q, {
      reservationId: 'res-taker',
      partyId: 'taker',
      assetId: h('aa'),
      amountAtoms: '100',
      expiresAtBlock: '400',
    }),
  ];
}

function makeSwap(q = quote()): EefiSpotSwapV1 {
  return createEefiSpotSwap({
    quote: q,
    acceptance: acceptance(q),
    terms: makeTerms(q),
    reservations: reservations(q),
    hashlock,
    baseTimelockBlock: '300',
    quoteTimelockBlock: '350',
    currentBlock: '100',
  });
}

const confirmed = { state: 'confirmed' as const, txId: 'tx-1' };

describe('RFC-054 v1 — spot exchange core', () => {
  it('creates an accepted, reserved swap bound to the quote', () => {
    const swap = makeSwap();
    expect(swap.status).toBe('reserved');
    expect(swap.quoteId).toBe(quote().quoteId);
    expect(swap.baseLeg).toMatchObject({ leg: 'base', status: 'unlocked', amountAtoms: '100' });
    expect(swap.quoteLeg).toMatchObject({ leg: 'quote', status: 'unlocked', amountAtoms: '200' });
    expect(swap.reservationIds).toEqual(['res-maker', 'res-taker']);
  });

  it('rejects a tampered quote, expired acceptance, wrong domain/taker/signature', () => {
    const q = quote();
    const tampered = { ...q, priceAtoms: '3' };
    expect(() => createEefiSpotAcceptance(tampered, {
      takerId: 'taker', domain: 'minima:test', signatureRef: q.signatureRef, acceptedAtBlock: '100',
    })).toThrow(/quoteId does not match canonical quote/);

    expect(() => createEefiSpotAcceptance(q, {
      takerId: 'taker', domain: 'minima:test', signatureRef: q.signatureRef, acceptedAtBlock: '501',
    })).toThrow(expect.objectContaining({ code: 'QUOTE_EXPIRED' }));

    expect(() => createEefiSpotAcceptance(q, {
      takerId: 'taker', domain: 'other', signatureRef: q.signatureRef, acceptedAtBlock: '100',
    })).toThrow(expect.objectContaining({ code: 'DOMAIN_MISMATCH' }));

    expect(() => createEefiSpotAcceptance(q, {
      takerId: 'other', domain: 'minima:test', signatureRef: q.signatureRef, acceptedAtBlock: '100',
    })).toThrow(expect.objectContaining({ code: 'TAKER_MISMATCH' }));

    expect(() => createEefiSpotAcceptance(q, {
      takerId: 'taker', domain: 'minima:test', signatureRef: h('cc'), acceptedAtBlock: '100',
    })).toThrow(expect.objectContaining({ code: 'SIGNATURE_MISMATCH' }));
  });

  it('rejects an expired or mismatched reservation', () => {
    const q = quote();
    const expired = reservations(q).map((r) => ({ ...r, expiresAtBlock: '100' }));
    expect(() => createEefiSpotSwap({
      quote: q,
      acceptance: acceptance(q),
      terms: makeTerms(q),
      reservations: expired,
      hashlock,
      baseTimelockBlock: '300',
      quoteTimelockBlock: '350',
      currentBlock: '100',
    })).toThrow(expect.objectContaining({ code: 'RESERVATION_EXPIRED' }));

    const wrong = reservations(q);
    wrong[0] = { ...wrong[0], amountAtoms: '199' };
    expect(() => createEefiSpotSwap({
      quote: q,
      acceptance: acceptance(q),
      terms: makeTerms(q),
      reservations: wrong,
      hashlock,
      baseTimelockBlock: '300',
      quoteTimelockBlock: '350',
      currentBlock: '100',
    })).toThrow(expect.objectContaining({ code: 'RESERVATION_MISMATCH' }));
  });

  it('rejects a quote amount outside the quoted price/slippage', () => {
    const q = quote();
    expect(() => createEefiSpotSwap({
      quote: q,
      acceptance: acceptance(q),
      terms: { ...makeTerms(q), quoteAmountAtoms: '250' },
      reservations: reservations(q),
      hashlock,
      baseTimelockBlock: '300',
      quoteTimelockBlock: '350',
      currentBlock: '100',
    })).toThrow(expect.objectContaining({ code: 'WRONG_AMOUNT' }));
  });

  it('locks both legs, claims with the correct secret, and reconciles', () => {
    let swap = makeSwap();
    swap = applyEefiSpotEvent(swap, { type: 'lock', leg: 'base' }, '100');
    swap = applyEefiSpotEvent(swap, { type: 'lock', leg: 'quote' }, '100');
    expect(swap.status).toBe('locked');

    swap = applyEefiSpotEvent(swap, { type: 'claim', leg: 'base', secret, evidence: confirmed }, '150');
    expect(swap.status).toBe('locked');
    expect(swap.baseLeg.status).toBe('claimed');

    swap = applyEefiSpotEvent(swap, { type: 'claim', leg: 'quote', secret, evidence: confirmed }, '150');
    expect(swap.status).toBe('claimed');
    swap = applyEefiSpotEvent(swap, { type: 'reconcile', evidence: { state: 'reconciled' } }, '160');
    expect(swap.status).toBe('reconciled');
  });

  it('rejects a wrong secret and missing/pre-broadcast evidence', () => {
    let swap = makeSwap();
    swap = applyEefiSpotEvent(swap, { type: 'lock', leg: 'base' }, '100');
    swap = applyEefiSpotEvent(swap, { type: 'lock', leg: 'quote' }, '100');

    expect(() => applyEefiSpotEvent(swap, {
      type: 'claim', leg: 'base', secret: h('22'), evidence: confirmed,
    }, '150')).toThrow(expect.objectContaining({ code: 'WRONG_SECRET' }));

    expect(() => applyEefiSpotEvent(swap, {
      type: 'claim', leg: 'base', secret, evidence: { state: 'broadcast' },
    }, '150')).toThrow(expect.objectContaining({ code: 'EVIDENCE_MISSING' }));

    expect(() => applyEefiSpotEvent(swap, {
      type: 'claim', leg: 'base', secret,
    } as never, '150')).toThrow(expect.objectContaining({ code: 'EVIDENCE_MISSING' }));
  });

  it('refunds both legs after the timelock and reconciles', () => {
    let swap = makeSwap();
    swap = applyEefiSpotEvent(swap, { type: 'lock', leg: 'base' }, '100');
    swap = applyEefiSpotEvent(swap, { type: 'lock', leg: 'quote' }, '100');

    expect(() => applyEefiSpotEvent(swap, { type: 'refund', leg: 'base', evidence: confirmed }, '299'))
      .toThrow(expect.objectContaining({ code: 'TIMELOCK_NOT_REACHED' }));

    swap = applyEefiSpotEvent(swap, { type: 'refund', leg: 'base', evidence: confirmed }, '300');
    swap = applyEefiSpotEvent(swap, { type: 'refund', leg: 'quote', evidence: confirmed }, '350');
    expect(swap.status).toBe('refunded');
    swap = applyEefiSpotEvent(swap, { type: 'reconcile', evidence: { state: 'reconciled' } }, '360');
    expect(swap.status).toBe('reconciled');
  });

  it('rejects a claim after the timelock', () => {
    let swap = makeSwap();
    swap = applyEefiSpotEvent(swap, { type: 'lock', leg: 'base' }, '100');
    expect(() => applyEefiSpotEvent(swap, {
      type: 'claim', leg: 'base', secret, evidence: confirmed,
    }, '300')).toThrow(expect.objectContaining({ code: 'TIMELOCK_EXPIRED' }));
  });

  it('surfaces partial settlement when one leg is claimed and the other refunded', () => {
    let swap = makeSwap();
    swap = applyEefiSpotEvent(swap, { type: 'lock', leg: 'base' }, '100');
    swap = applyEefiSpotEvent(swap, { type: 'lock', leg: 'quote' }, '100');
    swap = applyEefiSpotEvent(swap, { type: 'claim', leg: 'base', secret, evidence: confirmed }, '150');

    expect(() => applyEefiSpotEvent(swap, {
      type: 'refund', leg: 'quote', evidence: confirmed,
    }, '350')).toThrow(expect.objectContaining({ code: 'PARTIAL_SETTLEMENT' }));

    expect(() => applyEefiSpotEvent(swap, {
      type: 'reconcile', evidence: { state: 'reconciled' },
    }, '360')).toThrow(expect.objectContaining({ code: 'PARTIAL_SETTLEMENT' }));
  });

  it('fails closed before any leg locks and is inert afterwards', () => {
    const swap = makeSwap();
    const failed = applyEefiSpotEvent(swap, { type: 'fail', code: 'QUOTE_EXPIRED' }, '100');
    expect(failed.status).toBe('failed');
    expect(failed.failure).toEqual({ code: 'QUOTE_EXPIRED' });
    expect(applyEefiSpotEvent(failed, { type: 'lock', leg: 'base' }, '100')).toBe(failed);

    const locked = applyEefiSpotEvent(swap, { type: 'lock', leg: 'base' }, '100');
    expect(() => applyEefiSpotEvent(locked, { type: 'fail', code: 'QUOTE_EXPIRED' }, '100'))
      .toThrow(expect.objectContaining({ code: 'INVALID_TRANSITION' }));
  });

  it('never mutates the input state', () => {
    const swap = makeSwap();
    const locked = applyEefiSpotEvent(swap, { type: 'lock', leg: 'base' }, '100');
    expect(swap.baseLeg.status).toBe('unlocked');
    expect(locked.baseLeg.status).toBe('locked');
    expect(locked).not.toBe(swap);
  });

  it('exposes the error code on every protocol rejection', () => {
    try {
      createEefiSpotSwap({
        quote: quote(),
        acceptance: acceptance(quote()),
        terms: makeTerms(quote()),
        reservations: reservations(quote()),
        hashlock: '0x00',
        baseTimelockBlock: '300',
        quoteTimelockBlock: '350',
        currentBlock: '100',
      });
      throw new Error('expected rejection');
    } catch (error) {
      expect(error).toBeInstanceOf(EefiSpotError);
      expect((error as EefiSpotError).code).toBe('WRONG_SECRET');
    }
  });
});
