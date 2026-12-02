import type { CapacityWarning } from './types.js';
import { ChannelCapacityError } from './errors.js';

export const WOTS_CAPACITY_TOTAL = 4096;
export const CAPACITY_WARNING_APPROACHING = Math.floor(WOTS_CAPACITY_TOTAL * 0.75);
export const CAPACITY_WARNING_CRITICAL = Math.floor(WOTS_CAPACITY_TOTAL * 0.90);
export const CAPACITY_NEAR_EXHAUSTION = Math.floor(WOTS_CAPACITY_TOTAL * 0.95);

/**
 * R2-CH-3: the largest sequence advance one update may claim.
 *
 * Every signed state consumes two WOTS leaves (update + pre-signed settlement),
 * but the *sequence number* is the peer's choice: co-signing only required
 * `sequence > currentSequence`. A peer could therefore propose a sequence close
 * to the capacity ceiling against a channel at 0 and seal the whole remaining
 * range in one message, permanently disabling the channel while spending a
 * single pair of leaves (the ledger's probe: `assessCapacity(1945)` accepts and
 * `assessCapacity(1946)` rejects). A legitimate eltoo update advances by one; a
 * jump wider than this bound is never a normal update, and bounding it caps how
 * much sequence range one message can destroy.
 */
export const MAX_SEQUENCE_ADVANCE = 64;

export function assessCapacity(used: number): { warning?: CapacityWarning; nearExhaustion: boolean } {
  if (used >= WOTS_CAPACITY_TOTAL) {
    throw new ChannelCapacityError(used, WOTS_CAPACITY_TOTAL);
  }
  if (used >= CAPACITY_NEAR_EXHAUSTION) {
    return { warning: 'critical', nearExhaustion: true };
  }
  if (used >= CAPACITY_WARNING_CRITICAL) {
    return { warning: 'critical', nearExhaustion: false };
  }
  if (used >= CAPACITY_WARNING_APPROACHING) {
    return { warning: 'approaching', nearExhaustion: false };
  }
  return { nearExhaustion: false };
}

export function flatSigningIndex(l1: number, l2: number): number {
  return l1 * 64 + l2;
}
