import { canonicalJsonStrict } from '@totemsdk/core';
import { sha3_256 } from '@totemsdk/core/wasm';

/**
 * Registered factory-state commitment domain (TVI-A1 §6 / A3 §5). Hashed as
 * `sha3_256(UTF8(domain + canonicalJsonStrict(value)))`.
 */
const FACTORY_STATE_DOMAIN = 'totem.omnia.factory.v1';

/**
 * Deterministic UTF-16 code-unit comparison. `localeCompare` is locale- and
 * ICU-dependent and must never order commitment input (TVI-A1 §6: keys are
 * sorted lexicographically, deterministically across all runtimes).
 */
function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Compute the canonical 32-byte state commitment for N-of-N factory signing.
 *
 * Covers:
 *   - factoryId        (factory context isolation)
 *   - sequence         (monotonicity; prevents replay of old state)
 *   - pendingAllocations (the proposed allocation split being signed)
 *   - virtualChannelIds (list of currently open VCs; prevents forgery of VC state)
 *
 * All fields are sorted lexicographically (code-unit order) for determinism
 * regardless of the order in which keys appear in the caller's objects or the
 * runtime's locale.
 *
 * This commitment is what every party signs via `FactorySignerOps.sign`, and
 * what `FactorySignerOps.verify` checks against each stored signature.
 */
export function computeFactoryStateCommitment(
  factoryId: string,
  sequence: number,
  pendingAllocations: Record<string, bigint>,
  virtualChannelIds: string[],
): Uint8Array {
  const canonical = {
    factoryId,
    sequence,
    allocations: Object.fromEntries(
      Object.entries(pendingAllocations)
        .sort(([a], [b]) => compareCodeUnits(a, b))
        .map(([k, v]) => [k, v.toString()]),
    ),
    virtualChannelIds: [...virtualChannelIds].sort(compareCodeUnits),
  };
  return sha3_256(
    new TextEncoder().encode(FACTORY_STATE_DOMAIN + canonicalJsonStrict(canonical)),
  );
}
