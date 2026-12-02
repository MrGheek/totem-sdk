import type { OmniaLspManifest } from './manifest.js';
import { applyBpsUnits, parseBps, parseDecimalUnits } from './decimal.js';
import { computeOpenFees, DEFAULT_FEE_BASIS } from './fees.js';

export type OmniaLspDirection = 'send' | 'receive' | 'both';

export interface OmniaLspCandidate {
  manifest: OmniaLspManifest;
  /** Deterministic provider-bond score, 0..100. */
  score: number;
  /** Claimed capacity in decimal units for the requested asset. */
  inboundCapacity: string;
  outboundCapacity: string;
  /** Uptime in basis points, 0..10000. */
  uptimeBps?: number;
  bonded?: boolean;
}

export interface OmniaLspRankingRequest {
  tokenId: string;
  amount: string;
  direction: OmniaLspDirection;
  requireLease?: boolean;
  requireJit?: boolean;
  maxOpenFeeBps?: number;
  now?: number;
}

export interface OmniaLspRankingPolicy {
  minScore?: number;
  requireBond?: boolean;
  allowHosted?: boolean;
  minUptimeBps?: number;
}

export interface OmniaLspRankedProvider {
  candidate: OmniaLspCandidate;
  score: number;
  /** Capacity relevant to the requested direction. */
  capacity: string;
  reasons: string[];
}

/**
 * Parse a capacity/amount quantity (R2-LSP-11).
 *
 * `"0"` is a legitimate advertisement — "nothing available in this direction" —
 * and `parseDecimalUnits` rejects zero by default. Validating capacity with
 * `unitsOf` therefore classified an honest `"0"` as malformed and dropped the
 * provider with `invalid capacity`, including for a direction that only reads
 * the *other* side of its advertisement. Zero stays legal here; the capacity
 * comparison then decides sufficiency for the direction actually requested.
 */
function quantityUnits(value: string): bigint | undefined {
  const parsed = parseDecimalUnits(value, { allowZero: true });
  return parsed.ok ? parsed.units : undefined;
}

/** The candidate capacity fields the requested direction actually depends on. */
function requiredCapacitySides(
  direction: OmniaLspDirection,
): Array<'inboundCapacity' | 'outboundCapacity'> {
  if (direction === 'send') return ['outboundCapacity'];
  if (direction === 'receive') return ['inboundCapacity'];
  return ['inboundCapacity', 'outboundCapacity'];
}

function gte(a: string, b: string): boolean {
  const left = quantityUnits(a);
  const right = quantityUnits(b);
  return left !== undefined && right !== undefined && left >= right;
}

function capacityFor(
  candidate: OmniaLspCandidate,
  direction: OmniaLspDirection,
): string {
  if (direction === 'send') return candidate.outboundCapacity;
  if (direction === 'receive') return candidate.inboundCapacity;
  return gte(candidate.inboundCapacity, candidate.outboundCapacity)
    ? candidate.outboundCapacity
    : candidate.inboundCapacity;
}

function hasCapacity(candidate: OmniaLspCandidate, direction: OmniaLspDirection, amount: string): boolean {
  if (direction === 'send') return gte(candidate.outboundCapacity, amount);
  if (direction === 'receive') return gte(candidate.inboundCapacity, amount);
  return gte(candidate.inboundCapacity, amount) && gte(candidate.outboundCapacity, amount);
}

/**
 * R2-LSP-5 / R2-LSP-12: the opening fee a candidate would actually charge.
 *
 * The old helper returned `fees.openBps ?? 0`, so a manifest that priced with
 * `openFlat` presented as 0 bps: it passed every `maxOpenFeeBps` ceiling and
 * won every fee tiebreak against providers that charged an honest percentage.
 * The shared schedule resolves flat and percentage fees into one atom amount
 * (`total` basis, the same basis quotes and admission use), so both forms are
 * compared as the consumer would pay them. A lease-requiring request also pays
 * `leaseBps` at open, so `lease` folds that component in — leaving it out let a
 * lease fee sit outside the rate ceiling (R2-LSP-12).
 */
function chargedFeeUnits(
  manifest: OmniaLspManifest,
  amount: string,
  lease = false,
): bigint | undefined {
  const fees = computeOpenFees(
    manifest,
    { localAmount: amount, remoteAmount: '0', lease },
    DEFAULT_FEE_BASIS,
  );
  return fees.ok ? fees.schedule.totalFeeUnits : undefined;
}

function uptimeBps(candidate: OmniaLspCandidate): number {
  return candidate.uptimeBps ?? 0;
}

function compareCandidates(
  a: OmniaLspRankedProvider,
  b: OmniaLspRankedProvider,
  request: OmniaLspRankingRequest,
): number {
  if (a.score !== b.score) return b.score - a.score;

  // R2-LSP-5: compare the fee in atoms, not the bps field. Unpriceable
  // candidates sort last (and are rejected outright when a ceiling is set).
  const lease = request.requireLease === true;
  const feeA = chargedFeeUnits(a.candidate.manifest, request.amount, lease);
  const feeB = chargedFeeUnits(b.candidate.manifest, request.amount, lease);
  if (feeA !== feeB) {
    if (feeA === undefined) return 1;
    if (feeB === undefined) return -1;
    return feeA < feeB ? -1 : 1;
  }

  const capA = quantityUnits(capacityFor(a.candidate, request.direction)) ?? -1n;
  const capB = quantityUnits(capacityFor(b.candidate, request.direction)) ?? -1n;
  if (capA !== capB) return capB > capA ? 1 : -1;

  const uptimeA = uptimeBps(a.candidate);
  const uptimeBpsB = uptimeBps(b.candidate);
  if (uptimeA !== uptimeBpsB) return uptimeBpsB - uptimeA;

  return a.candidate.manifest.providerId.localeCompare(b.candidate.manifest.providerId);
}

/**
 * Rank providers deterministically for a request.
 *
 * This is a policy filter plus a stable sort. It does not verify manifests or
 * reserve capacity; callers MUST verify the manifest signature, identity
 * binding and freshness before ranking, and MUST treat capacity as a hint.
 */
export function rankProviders(
  candidates: readonly OmniaLspCandidate[],
  request: OmniaLspRankingRequest,
  policy: OmniaLspRankingPolicy = {},
): OmniaLspRankedProvider[] {
  const now = request.now ?? Date.now();
  const minScore = policy.minScore ?? 0;
  const minUptime = policy.minUptimeBps ?? 0;
  const allowHosted = policy.allowHosted ?? false;

  const ranked: OmniaLspRankedProvider[] = [];

  for (const candidate of candidates) {
    const manifest = candidate.manifest;
    const reasons: string[] = [];

    if (manifest.expiresAt <= now) {
      reasons.push('manifest expired');
    }

    const asset = manifest.assets.find((entry) => entry.tokenId === request.tokenId);
    if (!asset) reasons.push('asset not offered');
    if (asset) {
      if (!gte(request.amount, asset.minChannel)) reasons.push('amount below provider minimum');
      if (!gte(asset.maxChannel, request.amount)) reasons.push('amount above provider maximum');
    }

    if (
      requiredCapacitySides(request.direction).some(
        (side) => quantityUnits(candidate[side]) === undefined,
      )
    ) {
      reasons.push('invalid capacity');
    } else if (!hasCapacity(candidate, request.direction, request.amount)) {
      reasons.push('insufficient capacity for direction');
    }
    if (request.requireLease === true && !manifest.terms.lease) {
      reasons.push('lease not offered');
    }
    if (request.requireJit === true && !manifest.terms.jit) {
      reasons.push('JIT not offered');
    }
    if (!allowHosted && (manifest.custody.mode === 'hosted' || manifest.custody.canMoveFunds)) {
      reasons.push('hosted custody not allowed');
    }
    if (candidate.score < minScore) {
      reasons.push('provider score below policy minimum');
    }
    if (policy.requireBond === true && candidate.bonded !== true) {
      reasons.push('provider bond required');
    }
    if (uptimeBps(candidate) < minUptime) {
      reasons.push('uptime below policy minimum');
    }
    if (request.maxOpenFeeBps !== undefined) {
      // R2-LSP-5: the ceiling applies to the fee the candidate would charge,
      // whatever form the manifest prices it in. Rejecting an unpriceable
      // schedule is deliberate: it cannot be shown to obey the ceiling.
      // R2-LSP-7: a fractional ceiling is malformed input, not a reason to
      // throw out of `rankProviders`; every candidate is refused instead.
      // R2-LSP-12: the ceiling covers the lease component too.
      const rate = parseBps(request.maxOpenFeeBps, 'maxOpenFeeBps');
      const amountUnits = quantityUnits(request.amount);
      const fee = chargedFeeUnits(manifest, request.amount, request.requireLease === true);
      if (!rate.ok) {
        reasons.push(rate.error);
      } else if (amountUnits === undefined || fee === undefined) {
        reasons.push('open fee cannot be priced against the request ceiling');
      } else if (fee > applyBpsUnits(amountUnits, rate.bps)) {
        reasons.push('open fee above request maximum');
      }
    }

    if (reasons.length === 0) {
      ranked.push({
        candidate,
        score: candidate.score,
        capacity: capacityFor(candidate, request.direction),
        reasons,
      });
    }
  }

  return ranked.sort((a, b) => compareCandidates(a, b, request));
}
