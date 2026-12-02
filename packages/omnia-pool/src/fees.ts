/**
 * omnia-pool/fees.ts — Fee recording, claiming, and compounding primitives.
 */

import {
  attachLiquidityFeeRecord,
  assertSettledFeePayoutUsable,
  computePoolUtilisation,
  consumeSettledFeePayout,
  isEarnableSource,
  recordLiquidityFee,
  verifyLiquidityFeeRecord,
  type FeeSource,
  type LiquidityBondRegistryState,
  type LiquidityFeeRecord,
  type LiquidityPoolManifest,
  type LiquidityPosition,
} from '@totemsdk/liquidity-bond';
import type { ClaimFeesOptions, CompoundFeesOptions, OmniaPoolFeeRecord, RecordPoolFeeParams } from './types.js';
import { resolveRegisteredPosition } from './position-guard.js';

function splitFee(
  gross: bigint,
  lpBps: number,
  operatorBps: number,
): { lp: bigint; operator: bigint } {
  const lp = (gross * BigInt(lpBps)) / 10000n;
  const operator = (gross * BigInt(operatorBps)) / 10000n;
  return { lp, operator };
}

/**
 * OMN-188: the registry manifest is the only fee-split authority. A caller that
 * supplies a different asset or policy for the same pool is rejected rather than
 * silently mis-accounting operator revenue.
 */
function assertRegisteredPool(
  registered: LiquidityPoolManifest,
  claimed: LiquidityPoolManifest,
): LiquidityPoolManifest {
  const mismatches: string[] = [];
  if (claimed.poolId !== registered.poolId) mismatches.push('poolId');
  if (claimed.asset !== registered.asset) mismatches.push('asset');
  if ((claimed.feePolicy?.feeModel ?? 'pro-rata') !== (registered.feePolicy?.feeModel ?? 'pro-rata')) {
    mismatches.push('feePolicy.feeModel');
  }
  if ((claimed.feePolicy?.lpFeeBps ?? 0) !== (registered.feePolicy?.lpFeeBps ?? 0)) {
    mismatches.push('feePolicy.lpFeeBps');
  }
  if ((claimed.feePolicy?.operatorFeeBps ?? 0) !== (registered.feePolicy?.operatorFeeBps ?? 0)) {
    mismatches.push('feePolicy.operatorFeeBps');
  }
  if (mismatches.length > 0) {
    throw new Error(
      `recordPoolFee: caller pool manifest disagrees with the registered pool `
      + `(${mismatches.join(', ')}); the registered policy is authoritative`,
    );
  }
  return registered;
}

/**
 * OMN-187: a manual adjustment counts only when a live verifier confirms the
 * supplied proof. The caller cannot make an adjustment verified by asserting it.
 */
async function verifyManualAdjustment(
  params: RecordPoolFeeParams,
  position: LiquidityPosition,
): Promise<boolean> {
  if (params.adjustmentProof === undefined) return false;
  const verifier = params.adjustmentVerifier;
  if (!verifier || typeof verifier.verifyAdjustment !== 'function') return false;
  const verdict = await verifier.verifyAdjustment({
    positionId: position.positionId,
    poolId: position.poolId,
    amount: BigInt(params.grossAmount),
    proof: params.adjustmentProof,
  });
  return verdict?.valid === true;
}

/**
 * Record a fee against a pool position, splitting between LP and operator.
 *
 * The split comes from the pool manifest registered in `registry.pools`, never
 * from the caller's copy (OMN-188). `verified` is never accepted from the
 * caller: for an earnable source the earn-proof is run through the supplied
 * `feeProofVerifier` (the same verifier `verifyLiquidityFeeRecord` uses), and a
 * manual adjustment only becomes verified through `adjustmentVerifier`. Records
 * that fail (or skip) verification are stored for audit but never counted
 * toward LP entitlement or NAV.
 */
export async function recordPoolFee(
  params: RecordPoolFeeParams,
  registry: LiquidityBondRegistryState,
): Promise<{
  feeRecord: LiquidityFeeRecord;
  registry: LiquidityBondRegistryState;
}> {
  const registered = registry.pools[params.pool.poolId];
  if (!registered) {
    throw new Error(`recordPoolFee: pool ${params.pool.poolId} is not registered`);
  }
  // R2-POOL-7: the registry position is authoritative. The record (and the
  // verifier input) is built from it, so a caller cannot attach fees to a
  // position whose pool, amount or status it does not actually hold.
  const position = resolveRegisteredPosition(registry, params.position, 'recordPoolFee');
  const pool = assertRegisteredPool(registered, params.pool);
  if (position.poolId !== pool.poolId) {
    throw new Error(
      `recordPoolFee: position ${position.positionId} belongs to pool `
      + `${position.poolId}, not ${pool.poolId}`,
    );
  }

  const gross = BigInt(params.grossAmount);
  const policy = pool.feePolicy;
  const lpBps = policy?.lpFeeBps ?? 0;
  const operatorBps = policy?.operatorFeeBps ?? 0;
  const { lp, operator } = splitFee(gross, lpBps, operatorBps);

  const recorded = recordLiquidityFee({
    positionId: position.positionId,
    poolId: pool.poolId,
    feeAsset: pool.asset,
    grossFeeAmount: gross,
    lpFeeAmount: lp,
    operatorFeeAmount: operator,
    source: params.source,
    earnProof: params.earnProof,
    metadata: params.metadata,
  });

  let feeRecord = recorded;
  if (params.source === 'manual-adjustment') {
    feeRecord = { ...recorded, verified: await verifyManualAdjustment(params, position) };
  } else if (isEarnableSource(recorded.source)) {
    const check = await verifyLiquidityFeeRecord({
      record: recorded,
      position,
      feeProofVerifier: params.feeProofVerifier,
    });
    feeRecord = { ...recorded, verified: check.ok === true };
  }

  const nextRegistry = attachLiquidityFeeRecord(registry, feeRecord);
  return { feeRecord, registry: nextRegistry };
}

/**
 * R2-POOL-6: the single trust model for a fee record, shared by NAV and by the
 * LP entitlement.
 *
 * `sumLpFeesForPosition` only filters *earnable* sources by `verified`, so a
 * `manual-adjustment` record counted toward the entitlement even when no
 * adjustment verifier confirmed it. NAV dropped it, which let a position report
 * `nav: 0, accruedFees: 0` while `computeUnclaimedFees` offered the same record
 * for claim against a settled payout — two answers for one number.
 *
 * Only a record that a verifier confirmed accrues; the internal claim/compound
 * reductions are written with `verified: true` after they consume a
 * verifier-backed settled payout, so they still net the entitlement down.
 */
export function feeRecordCounts(record: LiquidityFeeRecord): boolean {
  return record.verified === true;
}

/**
 * Compute the total unclaimed LP fee entitlement for a position.
 *
 * R2-POOL-6: uses the same predicate as `computePoolNAV` — an unverified record
 * (including an unverified manual adjustment) is audit data, not an entitlement.
 */
export function computeUnclaimedFees(
  position: LiquidityPosition,
  registry: LiquidityBondRegistryState,
): bigint {
  const records = registry.feeRecords[position.positionId] ?? [];
  return records
    .filter((r) => r.positionId === position.positionId)
    .filter(feeRecordCounts)
    .reduce((sum, r) => sum + (r.lpFeeAmount ?? 0n), 0n);
}

/**
 * Claim accrued LP fees. The claim is bound to a settled payout (`payoutRef`):
 * the LP fee balance is only reduced once a real payout (VTXO mint / channel
 * settlement) exists — preventing "claim then fail to pay" and double-claim.
 *
 * The payout must have been registered by `registerSettledFeePayout` (which
 * requires a live settlement verifier) and is consumed exactly once: an
 * unknown, mismatched or reused reference is rejected, not ignored.
 */
export function claimFees(
  pool: LiquidityPoolManifest,
  position: LiquidityPosition,
  registry: LiquidityBondRegistryState,
  opts: ClaimFeesOptions,
): {
  claimedAmount: bigint;
  registry: LiquidityBondRegistryState;
} {
  if (!opts.payoutRef) {
    throw new Error('claimFees requires a payoutRef (settled payout) to bind the claim to');
  }
  // OMN-191: resolve the registry position; the caller's copy is only a claim.
  const authoritativePosition = resolveRegisteredPosition(registry, position, 'claimFees');
  if (pool.poolId !== authoritativePosition.poolId) {
    throw new Error(`claimFees: position ${authoritativePosition.positionId} belongs to pool ${authoritativePosition.poolId}, not ${pool.poolId}`);
  }
  const unclaimed = computeUnclaimedFees(authoritativePosition, registry);
  const requested = opts.amount ? BigInt(opts.amount) : unclaimed;
  if (requested > unclaimed) {
    throw new Error('claim amount exceeds unclaimed fees');
  }
  if (requested <= 0n) {
    throw new Error('claim amount must be positive');
  }

  const feeRecord = recordLiquidityFee({
    positionId: authoritativePosition.positionId,
    poolId: authoritativePosition.poolId,
    feeAsset: authoritativePosition.asset,
    grossFeeAmount: 0n,
    lpFeeAmount: -requested,
    operatorFeeAmount: 0n,
    source: 'manual-adjustment',
    // OMN-187: this reduction is only ever written after the bound settled
    // payout was verified and consumed below, so it is a trusted adjustment.
    verified: true,
    payoutRef: opts.payoutRef,
    metadata: {
      action: 'claim',
      recipientAddress: opts.recipientAddress,
    },
  });

  const consumed = consumeSettledFeePayout(registry, opts.payoutRef, {
    positionId: authoritativePosition.positionId,
    poolId: authoritativePosition.poolId,
    amount: requested,
    consumedBy: feeRecord.feeRecordId,
  });
  const nextRegistry = attachLiquidityFeeRecord(consumed, feeRecord);
  return { claimedAmount: requested, registry: nextRegistry };
}

/**
 * Compound accrued LP fees back into the position's principal. Like claims,
 * compounding is bound to a registered settled payout that it consumes
 * (single-use), so the entitlement is only zeroed against a real execution.
 */
export function compoundFees(
  pool: LiquidityPoolManifest,
  position: LiquidityPosition,
  registry: LiquidityBondRegistryState,
  opts: CompoundFeesOptions,
): {
  compoundedAmount: bigint;
  position: LiquidityPosition;
  registry: LiquidityBondRegistryState;
} {
  if (!opts.payoutRef) {
    throw new Error('compoundFees requires a payoutRef (settled payout) to bind the compound to');
  }
  // OMN-191: the registry's position is authoritative; a caller copy that
  // disagrees (or a position that does not exist) is rejected.
  const authoritativePosition = resolveRegisteredPosition(registry, position, 'compoundFees');
  if (pool.poolId !== authoritativePosition.poolId) {
    throw new Error(`compoundFees: position ${authoritativePosition.positionId} belongs to pool ${authoritativePosition.poolId}, not ${pool.poolId}`);
  }
  const unclaimed = computeUnclaimedFees(authoritativePosition, registry);
  if (unclaimed <= 0n) {
    // Nothing to compound, but a forged or reused reference is still rejected
    // rather than silently ignored.
    assertSettledFeePayoutUsable(registry, opts.payoutRef, {
      positionId: authoritativePosition.positionId,
      poolId: authoritativePosition.poolId,
    });
    return { compoundedAmount: 0n, position: authoritativePosition, registry };
  }

  const feeRecord = recordLiquidityFee({
    positionId: authoritativePosition.positionId,
    poolId: authoritativePosition.poolId,
    feeAsset: authoritativePosition.asset,
    grossFeeAmount: 0n,
    lpFeeAmount: -unclaimed,
    operatorFeeAmount: 0n,
    source: 'manual-adjustment',
    // OMN-187: written only against a consumed, verifier-backed settled payout.
    verified: true,
    payoutRef: opts.payoutRef,
    metadata: { action: 'compound' },
  });

  const feeReg = attachLiquidityFeeRecord(
    consumeSettledFeePayout(registry, opts.payoutRef, {
      positionId: authoritativePosition.positionId,
      poolId: authoritativePosition.poolId,
      amount: unclaimed,
      consumedBy: feeRecord.feeRecordId,
    }),
    feeRecord,
  );

  const newAmount = authoritativePosition.amount + unclaimed;
  const updatedPosition: LiquidityPosition = {
    ...authoritativePosition,
    amount: newAmount,
    effectiveAmount: (authoritativePosition.effectiveAmount ?? authoritativePosition.amount) + unclaimed,
    availableAmount: (authoritativePosition.availableAmount ?? 0n) + unclaimed,
    updatedAt: Date.now(),
  };

  const positions = { ...feeReg.positions };
  positions[authoritativePosition.positionId] = updatedPosition;
  const nextRegistry: LiquidityBondRegistryState = {
    ...feeReg,
    positions,
    updatedAt: Date.now(),
  };

  return { compoundedAmount: unclaimed, position: updatedPosition, registry: nextRegistry };
}

/**
 * Get pool utilisation from the liquidity-bond registry.
 */
export function getUtilisation(
  pool: LiquidityPoolManifest,
  registry: LiquidityBondRegistryState,
): number {
  const positions = Object.values(registry.positions).filter((p) => p.poolId === pool.poolId);
  return computePoolUtilisation({ pool, positions });
}

/**
 * Convenience: record a fee and return the `OmniaPoolFeeRecord` view.
 */
export function toOmniaPoolFeeRecord(record: LiquidityFeeRecord): OmniaPoolFeeRecord {
  return {
    feeRecordId: record.feeRecordId,
    positionId: record.positionId,
    source: record.source,
    amount: record.grossFeeAmount.toString(),
    tokenId: record.feeAsset,
    recordedAt: record.recordedAt,
  };
}
