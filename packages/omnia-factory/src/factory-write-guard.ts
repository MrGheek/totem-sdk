/**
 * Factory write guard — monotonic, conflict-detecting factory writes.
 *
 * R2-FAC-4 (OMN-142): the same-sequence guard lived only inside
 * `createDurableFactoryStore().saveFactory`, and the factory write path
 * (`acceptFactory`, `reallocate`, the commit in `commitOpening`) never touched a
 * store, so the guard was dead code in practice: nothing in this package ever
 * constructed a store and nothing on the state-machine path consulted it. A host
 * that persisted factory records itself (or a caller that wrote the record with a
 * plain `set`) could therefore replace a committed factory with a *different*
 * record at the *same* sequence — two conflicting views of the same signed state
 * — and no code path would notice.
 *
 * This module owns the single implementation of the guard, so both the durable
 * store and the factory state-machine path apply exactly the same rule before a
 * record is written:
 *
 *   - a write that moves the factory backwards is refused (OMN-115), and
 *   - a write at the same sequence with different content is refused (OMN-142).
 *
 * An identical replay at the same sequence stays a no-op, so retrying a write
 * that may already have landed is still safe.
 *
 * The guard lives in its own module (rather than in the store) so the factory
 * write path can use it without pulling the storage package into every consumer
 * of `@totemsdk/omnia-factory`.
 */

import { StorageError } from '@totemsdk/storage/errors';
import type { ChannelFactory } from './types.js';

/**
 * The minimal persistence surface the factory write path needs. A
 * `DurableFactoryStore` satisfies this structurally, as does any host-owned
 * store the caller already has.
 */
export interface FactoryTransitionStore {
  saveFactory(factory: ChannelFactory): Promise<void>;
  getFactory(factoryId: string): Promise<ChannelFactory | undefined>;
}

/**
 * Deterministic content comparison for same-sequence writes (OMN-142).
 *
 * Object keys are sorted and binary/bigint values are canonicalized so two
 * records that differ only in key order, or in how a `Uint8Array`/`bigint` was
 * carried, compare equal — the guard must fire on *content* conflicts, not on
 * serialization noise.
 */
export function canonicalFactoryValue(value: unknown): unknown {
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (value instanceof Uint8Array) return `0x${Buffer.from(value).toString('hex')}`;
  if (Array.isArray(value)) return value.map(canonicalFactoryValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        // Code-unit ordering, not locale compare: the result must not depend on
        // the host's ICU data (see commitment.ts).
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, entry]) => [key, canonicalFactoryValue(entry)]),
    );
  }
  return value;
}

/** True when two factory records carry identical content. */
export function sameFactoryRecord(a: ChannelFactory, b: ChannelFactory): boolean {
  return JSON.stringify(canonicalFactoryValue(a)) === JSON.stringify(canonicalFactoryValue(b));
}

function signatureHex(sig: unknown): string {
  return sig instanceof Uint8Array ? Buffer.from(sig).toString('hex') : String(sig ?? '');
}

/**
 * R2-FAC-4: is `next` the same opening record with more signatures on it?
 *
 * An `opening` legitimately changes at a fixed sequence: the durable store
 * exists precisely so an N-of-N round can be persisted after each co-signature
 * and resumed after a restart, and every one of those writes is at the opening
 * sequence. That is not a fork — the commitment, terms and every previously
 * collected signature must be identical, and signatures may only be *added*.
 * Anything else at the same sequence is still a conflict.
 */
function isSignatureAccumulation(existing: ChannelFactory, next: ChannelFactory): boolean {
  if (existing.status !== 'opening' || next.status !== 'opening') return false;
  if (existing.currentSequence !== next.currentSequence) return false;
  const withoutSignatures = (factory: ChannelFactory): string => JSON.stringify(
    canonicalFactoryValue({ ...factory, pendingSignatures: {} }),
  );
  if (withoutSignatures(existing) !== withoutSignatures(next)) return false;
  const nextSignatures = next.pendingSignatures ?? {};
  for (const [partyId, signature] of Object.entries(existing.pendingSignatures ?? {})) {
    const kept = nextSignatures[partyId];
    if (!kept || signatureHex(kept) !== signatureHex(signature)) return false;
  }
  return true;
}

/**
 * R2-FAC-4 / OMN-115 / OMN-142: refuse a write that would roll the factory back
 * or fork it at the same sequence.
 *
 * Throws a `StorageError` with code `write-failed` so callers (and the durable
 * store) surface one error shape. `existing === undefined` means "no persisted
 * record yet" and always passes.
 */
export function assertFactoryWriteAllowed(
  existing: ChannelFactory | undefined,
  next: ChannelFactory,
): void {
  if (!existing) return;
  if (existing.factoryId !== next.factoryId) {
    throw new StorageError(
      `factory write guard received a record for ${next.factoryId} where ${existing.factoryId} was persisted`,
      'write-failed',
      { key: next.factoryId },
    );
  }
  // OMN-115: a delayed writer holding an older record must not roll the factory
  // back, even though the underlying snapshot CAS accepts the write itself.
  if (next.currentSequence < existing.currentSequence) {
    throw new StorageError(
      `refusing to overwrite factory ${next.factoryId} sequence ${existing.currentSequence} `
      + `with stale sequence ${next.currentSequence}`,
      'write-failed',
      { key: next.factoryId },
    );
  }
  // OMN-142 (R2-FAC-4): the same sequence names one signed state. Two different
  // payloads at that sequence are two different views of the same commitment —
  // one of them is wrong, and silently keeping either loses money. The one
  // legitimate same-sequence change is an opening that gained a signature.
  if (
    next.currentSequence === existing.currentSequence
    && !sameFactoryRecord(existing, next)
    && !isSignatureAccumulation(existing, next)
  ) {
    throw new StorageError(
      `refusing a conflicting write at factory ${next.factoryId} sequence ${next.currentSequence}`,
      'write-failed',
      { key: next.factoryId },
    );
  }
}

/**
 * R2-FAC-4: apply the guard on the factory write path and persist the record.
 *
 * Reads the persisted record first so the conflict is detected *before* the
 * write rather than by whatever the adapter happens to do, then delegates the
 * write to `store.saveFactory` (which applies the same guard again; the
 * duplication is intentional — a store must not rely on its callers).
 */
export async function persistFactoryTransition(
  store: FactoryTransitionStore,
  next: ChannelFactory,
): Promise<void> {
  const existing = await store.getFactory(next.factoryId);
  assertFactoryWriteAllowed(existing, next);
  await store.saveFactory(next);
}
