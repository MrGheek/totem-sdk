/**
 * omnia-pool/position-guard.ts — resolve a mutating primitive's position from
 * the registry instead of trusting the caller's object.
 *
 * OMN-191: withdraw, allocate and compound previously read
 * amount/effective/available/funding/receipt from the caller's position and
 * registered that object over the registry record. A caller could assert
 * chain-confirmed funding or an arbitrary amount. Every mutating primitive now
 * loads the authoritative position and rejects a claim that disagrees with it.
 *
 * Position creation stays on the verified deposit path (`depositToPool`).
 */

import type { LiquidityBondRegistryState, LiquidityPosition } from '@totemsdk/liquidity-bond';

function bigintOrZero(value: bigint | undefined): bigint {
  return value ?? 0n;
}

function fundingKey(position: LiquidityPosition): string {
  const funding = position.funding;
  if (!funding) return '';
  return [
    funding.status,
    funding.utxoRef,
    funding.tokenId ?? '',
    funding.amount.toString(),
    funding.txpowId ?? '',
  ].join('|');
}

function collectMismatches(claim: LiquidityPosition, stored: LiquidityPosition): string[] {
  const mismatches: string[] = [];
  if (claim.positionId !== stored.positionId) mismatches.push('positionId');
  if (claim.poolId !== stored.poolId) mismatches.push('poolId');
  if (claim.lpAddress !== stored.lpAddress) mismatches.push('lpAddress');
  if (claim.asset !== stored.asset) mismatches.push('asset');
  if (claim.amount !== stored.amount) mismatches.push('amount');
  if (bigintOrZero(claim.effectiveAmount) !== bigintOrZero(stored.effectiveAmount)) {
    mismatches.push('effectiveAmount');
  }
  if (bigintOrZero(claim.allocatedAmount) !== bigintOrZero(stored.allocatedAmount)) {
    mismatches.push('allocatedAmount');
  }
  if (bigintOrZero(claim.reservedAmount) !== bigintOrZero(stored.reservedAmount)) {
    mismatches.push('reservedAmount');
  }
  if (bigintOrZero(claim.availableAmount) !== bigintOrZero(stored.availableAmount)) {
    mismatches.push('availableAmount');
  }
  if (claim.status !== stored.status) mismatches.push('status');
  if ((claim.receiptId ?? undefined) !== (stored.receiptId ?? undefined)) mismatches.push('receiptId');
  if (fundingKey(claim) !== fundingKey(stored)) mismatches.push('funding');
  return mismatches;
}

/**
 * Return the registry's record for `claim.positionId`, or throw when it is
 * absent or the caller's copy disagrees with it on any accounting field.
 */
export function resolveRegisteredPosition(
  registry: LiquidityBondRegistryState,
  claim: LiquidityPosition,
  operation: string,
): LiquidityPosition {
  const stored = registry.positions[claim.positionId];
  if (!stored) {
    throw new Error(`${operation}: position ${claim.positionId} is not in the registry`);
  }
  const mismatches = collectMismatches(claim, stored);
  if (mismatches.length > 0) {
    throw new Error(
      `${operation}: caller position disagrees with the registry (${mismatches.join(', ')}); `
      + 'reload the position before mutating it',
    );
  }
  return stored;
}
