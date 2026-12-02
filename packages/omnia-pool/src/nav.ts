/**
 * omnia-pool/nav.ts — NAV, utilisation, and risk aggregation primitives.
 */

import {
  computePoolUtilisation,
  computePositionRiskScore,
  type LiquidityBondRegistryState,
  type LiquidityPoolManifest,
  type LiquidityPosition,
} from '@totemsdk/liquidity-bond';
import type { PoolNAV } from './types.js';
import { feeRecordCounts } from './fees.js';

/**
 * Position statuses that no longer represent live capital. A written-off
 * position must not contribute to committed capital, utilisation or NAV.
 */
const NON_CONTRIBUTING_STATUSES: ReadonlySet<string> = new Set([
  'withdrawn',
  'depleted',
  'invalid',
  'expired',
]);

function isExpired(position: LiquidityPosition, now: number): boolean {
  return position.expiresAt !== undefined && position.expiresAt <= now;
}

/**
 * Compute the net asset value of a pool from its registry state.
 *
 * NAV is the number PIPE broadcasts as POOL_NAV, so it must be spoof-proof:
 * only positions whose funding is chain-confirmed and whose status still
 * represents live capital contribute, and only fee records that a verifier
 * confirmed accrue. An optional `filter` narrows which positions contribute
 * further.
 */
export function computePoolNAV(
  pool: LiquidityPoolManifest,
  registry: LiquidityBondRegistryState,
  filter?: (position: LiquidityPosition) => boolean,
  now: number = Date.now(),
): PoolNAV {
  const positions = Object.values(registry.positions).filter(
    (p) =>
      p.poolId === pool.poolId &&
      p.funding?.status === 'chain-confirmed' &&
      !NON_CONTRIBUTING_STATUSES.has(p.status) &&
      !isExpired(p, now) &&
      (filter ? filter(p) : true),
  );
  const records = positions.flatMap((p) => registry.feeRecords[p.positionId] ?? []);

  let totalCommitted = 0n;
  let totalAllocated = 0n;
  let totalReserved = 0n;
  let totalAvailable = 0n;

  for (const pos of positions) {
    totalCommitted += pos.amount;
    totalAllocated += pos.allocatedAmount ?? 0n;
    totalReserved += pos.reservedAmount ?? 0n;
    totalAvailable += pos.availableAmount ?? 0n;
  }

  // OMN-187/R2-POOL-6: only verified records accrue. Manual adjustments are
  // stored by `recordPoolFee` as unverified unless an adjustment verifier
  // confirmed them, and the internal claim/compound reductions are written
  // verified because they consume a settled payout that a live verifier
  // registered. `computeUnclaimedFees` uses the same predicate, so NAV and the
  // claimable balance can never disagree about one record.
  const accruedFees = records
    .filter(feeRecordCounts)
    .reduce((sum, r) => sum + (r.lpFeeAmount ?? 0n), 0n);
  const nav = totalCommitted + accruedFees;

  return {
    totalCommitted,
    totalAllocated,
    totalReserved,
    totalAvailable,
    accruedFees,
    nav,
  };
}

/**
 * Compute aggregate pool risk score as the average of active position scores.
 */
export function computePoolRiskScore(
  pool: LiquidityPoolManifest,
  registry: LiquidityBondRegistryState,
): number {
  const positions = Object.values(registry.positions).filter(
    (p) => p.poolId === pool.poolId &&
      p.status !== 'withdrawn' &&
      p.status !== 'depleted' &&
      p.status !== 'invalid',
  );
  if (positions.length === 0) return 100;

  const sum = positions.reduce((acc, pos) => acc + computePositionRiskScore({ position: pos, pool }), 0);
  return Math.round(sum / positions.length);
}
