/**
 * N0 same-asset netting planner (RFC-088 §2, §4).
 *
 * A pure, dependency-free, deterministic planner for multilateral obligation
 * netting. It produces a *proposal*, not proof of discharge (RFC-088 §2):
 * nothing here moves money, reserves collateral, or fabricates a receipt.
 *
 * Constraints honoured:
 * - Pure functions only; no floating point, no I/O, no network / rpc / signing /
 *   chain dependencies, and no dependency on `@totemsdk/*` packages.
 * - All amounts are integer atoms (`bigint`).
 * - Netting is strictly single-asset (single `(networkId, assetId, assetScale)`
 *   scope). Obligations that disagree on the scope are never netted together —
 *   they can never cancel (RFC-088 §4 "Mixed asset obligations never cancel").
 *
 * The algorithm (§2): filter obligations (exclude disputes, duplicates, self
 * payments, out-of-scope asset/network/scale, already-discharged ids and
 * missing netting consent), canonical-sort by obligation id, accumulate
 * `net[payer] -= amount` and `net[payee] += amount`, assert `sum(net) == 0`,
 * then deterministically pair negative and positive positions by canonical
 * identity allocating `min(debt, credit)`.
 */

/** Non-negative integer amount in atoms (never a float). */
export type Atom = bigint;

/**
 * A single consented, collateralized obligation. Mirrors the RFC-088 §2
 * `ClearingObligationV1` shape, with amounts held as `bigint` atoms and an
 * optional asset scale for the "unmatched asset scales" filter.
 */
export interface ClearingObligation {
  obligationId: string;
  networkId: string;
  assetId: string;
  /**
   * Decimal scale of the asset (number of decimal places the atoms encode).
   * Defaults to `0`. Obligations with differing scales never cancel.
   */
  assetScale?: number;
  payer: string;
  payee: string;
  amountAtoms: Atom;
  /**
   * Signed netting-consent digest. An empty (or whitespace-only) digest means
   * the obligation carries no netting consent and is excluded from the batch.
   */
  nettingConsentDigest: string;
}

/** Netting-scope context: which obligations participate and what is enforced. */
export interface NettingInput {
  obligations: readonly ClearingObligation[];
  /**
   * Optional batch network scope. When provided, obligations on other networks
   * are excluded (soft filter). When omitted, inferred from the obligations and
   * a disagreement is rejected.
   */
  networkId?: string;
  /**
   * Optional batch asset scope. When provided, obligations in other assets are
   * excluded (soft filter). When omitted, inferred from the obligations and a
   * disagreement is rejected as `MIXED_ASSET` (mixed assets never cancel).
   */
  assetId?: string;
  /** Optional batch asset scale (defaults to `0`). */
  assetScale?: number;
  /** Obligation ids under dispute; excluded from the batch. */
  disputedIds?: ReadonlySet<string> | readonly string[];
  /** Obligation ids already discharged / reserved; excluded from the batch. */
  dischargedIds?: ReadonlySet<string> | readonly string[];
  /**
   * Locked collateral per participant. When provided, each participant's net
   * debit must be covered by their locked collateral or the plan fails with
   * `INSUFFICIENT_COLLATERAL`.
   */
  lockedCollateral?: ReadonlyMap<string, Atom> | readonly (readonly [string, Atom])[];
}

/** A single net position. `amount < 0` is a net debtor, `> 0` a net creditor. */
export interface NettingPosition {
  participant: string;
  amount: Atom;
}

/** A single planned settlement transfer of net principal. */
export interface NettingTransfer {
  from: string;
  to: string;
  amount: Atom;
}

/** The deterministic N0 netting plan. */
export interface NettingPlan {
  /** Net positions (non-zero only), sorted canonically by participant id. */
  netPositions: NettingPosition[];
  /** Deterministically paired transfers, sorted by payer then payee. */
  transfers: NettingTransfer[];
  /** Sum of the gross obligation amounts in the batch. */
  grossTotal: Atom;
  /** Sum of positive net positions (equals the total transfer amount). */
  netTotal: Atom;
  /**
   * Deterministic fingerprint of the included, canonically-sorted obligations.
   * A non-cryptographic FNV-1a 64-bit digest (RFC-088 §4 "permutations produce
   * same roots"); production authorization MUST use RFC-082 canonical digests.
   */
  obligationsRoot: string;
}

export type NettingErrorCode =
  | 'DUPLICATE_OBLIGATION'
  | 'MIXED_ASSET'
  | 'MIXED_NETWORK'
  | 'MIXED_SCALE'
  | 'NON_CONSERVING'
  | 'INSUFFICIENT_COLLATERAL'
  | 'INVALID_OBLIGATION';

export class NettingError extends Error {
  readonly code: NettingErrorCode;
  readonly details: string;

  constructor(code: NettingErrorCode, details: string) {
    super(`Netting error (${code}): ${details}`);
    this.name = 'NettingError';
    this.code = code;
    this.details = details;
  }
}

interface Scope {
  networkId: string;
  assetId: string;
  assetScale: number;
}

const FNV_OFFSET = 14695981039346656037n;
const FNV_PRIME = 1099511628211n;
const MASK_64 = (1n << 64n) - 1n;

const textEncoder = new TextEncoder();

function toIdSet(ids?: ReadonlySet<string> | readonly string[]): Set<string> {
  return ids == null ? new Set<string>() : new Set(ids);
}

function toAtomMap(
  entries?: ReadonlyMap<string, Atom> | readonly (readonly [string, Atom])[],
): Map<string, Atom> {
  return entries == null ? new Map<string, Atom>() : new Map(entries);
}

/** Canonical string comparison (UTF-16 code-unit order, deterministic). */
function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareById(a: ClearingObligation, b: ClearingObligation): number {
  return compareIds(a.obligationId, b.obligationId);
}

function addPosition(map: Map<string, Atom>, participant: string, delta: Atom): void {
  map.set(participant, (map.get(participant) ?? 0n) + delta);
}

function sumPositions(positions: ReadonlyMap<string, Atom>): Atom {
  let sum = 0n;
  for (const amount of positions.values()) sum += amount;
  return sum;
}

function assertConservation(positions: ReadonlyMap<string, Atom>): void {
  const sum = sumPositions(positions);
  if (sum !== 0n) {
    throw new NettingError('NON_CONSERVING', `net positions do not sum to zero: ${sum}`);
  }
}

function validateObligation(ob: ClearingObligation): void {
  const problems: string[] = [];
  if (typeof ob.obligationId !== 'string' || ob.obligationId.length === 0) {
    problems.push('obligationId must be a non-empty string');
  }
  if (typeof ob.networkId !== 'string' || ob.networkId.length === 0) {
    problems.push('networkId must be a non-empty string');
  }
  if (typeof ob.assetId !== 'string' || ob.assetId.length === 0) {
    problems.push('assetId must be a non-empty string');
  }
  if (typeof ob.payer !== 'string' || ob.payer.length === 0) {
    problems.push('payer must be a non-empty string');
  }
  if (typeof ob.payee !== 'string' || ob.payee.length === 0) {
    problems.push('payee must be a non-empty string');
  }
  if (typeof ob.nettingConsentDigest !== 'string') {
    problems.push('nettingConsentDigest must be a string');
  }
  if (typeof ob.amountAtoms !== 'bigint' || ob.amountAtoms < 0n) {
    problems.push('amountAtoms must be a non-negative bigint');
  }
  if (ob.assetScale !== undefined && (!Number.isSafeInteger(ob.assetScale) || ob.assetScale < 0)) {
    problems.push('assetScale must be a non-negative safe integer');
  }
  if (problems.length > 0) {
    throw new NettingError(
      'INVALID_OBLIGATION',
      `${String(ob.obligationId)}: ${problems.join('; ')}`,
    );
  }
}

/**
 * Whether an obligation is a netting candidate regardless of scope: not a
 * self-payment, has consent, non-zero, and neither disputed nor discharged.
 */
function isCandidate(
  ob: ClearingObligation,
  disputed: ReadonlySet<string>,
  discharged: ReadonlySet<string>,
): boolean {
  if (ob.payer === ob.payee) return false;
  if ((ob.nettingConsentDigest ?? '').trim() === '') return false;
  if (ob.amountAtoms === 0n) return false;
  if (disputed.has(ob.obligationId)) return false;
  if (discharged.has(ob.obligationId)) return false;
  return true;
}

function isInScope(ob: ClearingObligation, scope: Scope): boolean {
  return (
    ob.networkId === scope.networkId &&
    ob.assetId === scope.assetId &&
    (ob.assetScale ?? 0) === scope.assetScale
  );
}

function inferUniqueString(
  candidates: readonly ClearingObligation[],
  field: 'networkId' | 'assetId',
  code: NettingErrorCode,
): string | undefined {
  let found: string | undefined;
  for (const ob of candidates) {
    const value = ob[field];
    if (found === undefined) found = value;
    else if (found !== value) {
      throw new NettingError(
        code,
        `obligations span multiple ${field} values ("${found}" vs "${value}"); they can never cancel`,
      );
    }
  }
  return found;
}

function inferUniqueScale(candidates: readonly ClearingObligation[]): number | undefined {
  let found: number | undefined;
  for (const ob of candidates) {
    const value = ob.assetScale ?? 0;
    if (found === undefined) found = value;
    else if (found !== value) {
      throw new NettingError(
        'MIXED_SCALE',
        `obligations span multiple asset scales (${found} vs ${value}); they can never cancel`,
      );
    }
  }
  return found;
}

function resolveScope(
  input: NettingInput,
  obligations: readonly ClearingObligation[],
  disputed: ReadonlySet<string>,
  discharged: ReadonlySet<string>,
): Scope {
  const candidates = obligations.filter((ob) => isCandidate(ob, disputed, discharged));
  const networkId = input.networkId ?? inferUniqueString(candidates, 'networkId', 'MIXED_NETWORK');
  const assetId = input.assetId ?? inferUniqueString(candidates, 'assetId', 'MIXED_ASSET');
  const assetScale = input.assetScale ?? inferUniqueScale(candidates);
  return {
    networkId: networkId ?? '',
    assetId: assetId ?? '',
    assetScale: assetScale ?? 0,
  };
}

function checkCollateral(
  net: ReadonlyMap<string, Atom>,
  collateral: ReadonlyMap<string, Atom>,
): void {
  for (const [participant, amount] of net) {
    if (amount < 0n) {
      const locked = collateral.get(participant) ?? 0n;
      if (locked < -amount) {
        throw new NettingError(
          'INSUFFICIENT_COLLATERAL',
          `participant ${participant} has net debit ${-amount} but only ${locked} locked collateral`,
        );
      }
    }
  }
}

/**
 * Deterministically pair negative and positive positions into transfers.
 *
 * Debtors (negative positions) and creditors (positive positions) are each
 * sorted by canonical participant identity, then matched in order, allocating
 * `min(debt, credit)` per transfer. Asserts conservation first (sum of all
 * positions must be zero).
 */
export function pairPositions(
  positions: ReadonlyMap<string, Atom> | readonly (readonly [string, Atom])[],
): NettingTransfer[] {
  const map = toAtomMap(positions);
  assertConservation(map);

  const debtors: Array<{ participant: string; amount: Atom }> = [];
  const creditors: Array<{ participant: string; amount: Atom }> = [];
  for (const [participant, amount] of map) {
    if (amount < 0n) debtors.push({ participant, amount: -amount });
    else if (amount > 0n) creditors.push({ participant, amount });
  }
  debtors.sort((a, b) => compareIds(a.participant, b.participant));
  creditors.sort((a, b) => compareIds(a.participant, b.participant));

  const transfers: NettingTransfer[] = [];
  let i = 0;
  let j = 0;
  while (i < debtors.length && j < creditors.length) {
    const amount = debtors[i].amount < creditors[j].amount ? debtors[i].amount : creditors[j].amount;
    transfers.push({ from: debtors[i].participant, to: creditors[j].participant, amount });
    debtors[i].amount -= amount;
    creditors[j].amount -= amount;
    if (debtors[i].amount === 0n) i += 1;
    if (creditors[j].amount === 0n) j += 1;
  }
  return transfers;
}

function fnv1a64(input: string): bigint {
  const bytes = textEncoder.encode(input);
  let hash = FNV_OFFSET;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * FNV_PRIME) & MASK_64;
  }
  return hash;
}

function serializeObligation(ob: ClearingObligation): string {
  return [
    ob.obligationId,
    ob.networkId,
    ob.assetId,
    String(ob.assetScale ?? 0),
    ob.payer,
    ob.payee,
    ob.amountAtoms.toString(),
    ob.nettingConsentDigest,
  ].join('\u0000');
}

function obligationsRoot(included: readonly ClearingObligation[]): string {
  const body = included.map(serializeObligation).join('\u0001');
  return '0x' + fnv1a64(body).toString(16).padStart(16, '0');
}

/** Plan same-asset netting for a batch of obligations (RFC-088 §2 N0). */
export function planNetting(input: NettingInput): NettingPlan {
  const obligations = input.obligations;
  const disputed = toIdSet(input.disputedIds);
  const discharged = toIdSet(input.dischargedIds);

  // 1. Fail closed on malformed obligations and duplicate ids.
  const seen = new Set<string>();
  for (const ob of obligations) {
    validateObligation(ob);
    if (seen.has(ob.obligationId)) {
      throw new NettingError(
        'DUPLICATE_OBLIGATION',
        `obligation id seen more than once: ${ob.obligationId}`,
      );
    }
    seen.add(ob.obligationId);
  }

  // 2. Determine the single-asset netting scope.
  const scope = resolveScope(input, obligations, disputed, discharged);

  // 3. Canonical-sort the obligations that remain in scope and are nettable.
  const included = obligations
    .filter((ob) => isCandidate(ob, disputed, discharged))
    .filter((ob) => isInScope(ob, scope))
    .sort(compareById);

  // 4. Accumulate net positions and gross total.
  const net = new Map<string, Atom>();
  let grossTotal = 0n;
  for (const ob of included) {
    addPosition(net, ob.payer, -ob.amountAtoms);
    addPosition(net, ob.payee, ob.amountAtoms);
    grossTotal += ob.amountAtoms;
  }

  // 5. Canonical net positions (non-zero only), sorted by participant id.
  const netPositions: NettingPosition[] = [];
  for (const [participant, amount] of net) {
    if (amount !== 0n) netPositions.push({ participant, amount });
  }
  netPositions.sort((a, b) => compareIds(a.participant, b.participant));

  // 6. Conservation invariant (always holds by construction; asserted defensively).
  assertConservation(net);

  // 7. Deterministic pairing of debtors to creditors.
  const transfers = pairPositions(net);

  // 8. Optional locked-collateral sufficiency for every net debit.
  if (input.lockedCollateral != null) {
    checkCollateral(net, toAtomMap(input.lockedCollateral));
  }

  // 9. Net total is the sum of positive positions (equals total transfers).
  let netTotal = 0n;
  for (const { amount } of netPositions) {
    if (amount > 0n) netTotal += amount;
  }

  return {
    netPositions,
    transfers,
    grossTotal,
    netTotal,
    obligationsRoot: obligationsRoot(included),
  };
}
