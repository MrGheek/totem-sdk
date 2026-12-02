/**
 * Durable settled-segment ledger (RFC-007 G9).
 *
 * Payment execution is multi-channel: a route spans several HTLC hops, each
 * fulfilled in reverse order by revealing the preimage. If the host dies
 * mid-route (after some hops settled, before others), the already-settled
 * segments — channel + HTLC + revealed preimage + settled-at — must survive a
 * restart so the node can (a) never re-lock or re-settle an already-committed
 * segment, and (b) reconcile still-pending locks. This ledger records exactly
 * those settled segments, keyed `channelId:htlcId`, idempotently.
 *
 * R2-RTR-3: a re-route started after a crash does not know the HTLC ids the
 * previous run locked, so an htlcId-only key lets it lock and settle the same
 * hashlock a second time. Recording additionally indexes `channelId|hashlock`
 * (when the hop carried one) makes the settlement visible to a re-route that
 * only knows the payment's hashlock.
 *
 * Backed by the shared revision-CAS snapshot store: corruption is surfaced
 * (never treated as absence), no silent downgrade, and concurrent hop
 * settlement is never lost.
 */

import {
  createRevisionedSnapshotStore,
  type RevisionedSnapshotStore,
} from '@totemsdk/storage/snapshot';
import type { StorageAdapterWithCapabilities, CasStore, WriteAckMode } from '@totemsdk/storage/types';
import { StorageError } from '@totemsdk/storage/errors';

const DEFAULT_NAMESPACE = 'totem_omnia_router:v1:';

/** A payment segment that has been irrevocably settled by preimage reveal. */
export interface SettledSegment {
  channelId: string;
  htlcId: string;
  /** Preimage revealed during settlement — must survive a mid-route restart. */
  preimage: string;
  /**
   * R2-RTR-3: hashlock the settled HTLC locked. Optional so segments recorded
   * before this field existed still type-check and load; when present the
   * ledger indexes it so a re-route that lost the htlcId can still see the
   * settlement.
   */
  hashlock?: string;
  /** Monotonic settlement timestamp. */
  settledAt: number;
  /** Optional hop-level detail for reconciliation (amount, counterpart, digest). */
  tokenId?: string;
  senderPublicKeyDigest?: string;
  recipientPublicKeyDigest?: string;
  /** Set once a segment is fully reconciled against the node's route state. */
  reconciled?: boolean;
}

export interface RouterLedgerState {
  /** `channelId:htlcId` → settled segment. */
  segments: Record<string, SettledSegment>;
  /**
   * R2-RTR-3: `channelId|hashlock` → segment key (`channelId:htlcId`).
   *
   * Additive section: snapshots written before this index existed simply lack
   * it and still open, and the existing `segments` keys keep their shape.
   * Optional because a ledger that has never recorded a hashlock has no index.
   */
  hashlockIndex?: Record<string, string>;
  /**
   * R2-CON-12: `channelId:htlcId` → settlement **intent**.
   *
   * A reveal is irreversible, but its durable record used to be written only
   * after `fulfillHTLC` had already committed the new channel state. A crash in
   * between lost the settlement entirely: the ledger said "not settled" and a
   * re-route locked and revealed the same hashlock a second time. The intent is
   * written *before* the fulfil and promoted into `segments` after it, so there
   * is no window in which the reveal is durable but unrecorded.
   *
   * Additive: snapshots that never took a write-ahead simply lack the section.
   * An intent is NOT a settlement — `isSettled`/`isSettledByHashlock` ignore it.
   */
  intents?: Record<string, SettledSegment>;
}

export interface DurableRouterLedgerOptions {
  /** Key namespace prefix; default `totem_omnia_router:v1:`. */
  readonly namespace?: string;
  /**
   * Required write acknowledgment; default `durably-acknowledged`. Pass
   * `volatile` only for tests/scratch adapters (e.g. `MemoryStore`).
   */
  readonly requireAckMode?: WriteAckMode;
}

export interface DurableRouterLedger {
  /** Idempotently record a settled segment. Re-recording the same segment is a no-op. */
  recordSettled(segment: SettledSegment): Promise<void>;
  /**
   * R2-CON-12: durably write a settlement **intent** before the irreversible
   * reveal. `recordSettled` promotes it (intent → segment); the reveal must not
   * depend on being able to write afterwards.
   */
  beginSettled(segment: SettledSegment): Promise<void>;
  /**
   * R2-CON-12: drop an intent whose reveal did not commit, so a retry (and
   * recovery) does not inherit a phantom settlement.
   */
  discardSettlement(channelId: string, htlcId: string): Promise<void>;
  /** R2-CON-12: intents written ahead but not yet confirmed as settled. */
  listSettlementIntents(): Promise<SettledSegment[]>;
  /** True when the given channel+HTLC already settled. */
  isSettled(channelId: string, htlcId: string): Promise<boolean>;
  /**
   * R2-RTR-3: true when a segment on this channel already settled with this
   * hashlock. A re-route after a crash knows the hashlock but not the HTLC id
   * the previous run locked, so this is the check that stops it re-locking and
   * re-settling the same hashlock. False when the segment was recorded without
   * a hashlock.
   */
  isSettledByHashlock(channelId: string, hashlock: string): Promise<boolean>;
  /** Retrieve a previously settled segment. */
  getSettled(channelId: string, htlcId: string): Promise<SettledSegment | undefined>;
  /** All settled segments, optionally filtered by channel. */
  listSettled(channelId?: string): Promise<SettledSegment[]>;
  /** Mark a settled segment as reconciled with the route state. */
  markReconciled(channelId: string, htlcId: string): Promise<void>;
  getRevision(): Promise<number>;
  hasState(): Promise<boolean>;
  getSnapshot(): Promise<RouterLedgerState>;
}

function segmentKey(channelId: string, htlcId: string): string {
  return `${channelId}:${htlcId}`;
}

/**
 * R2-RTR-3: hashlock index key. `|` separates the parts so a hashlock can never
 * be mistaken for the `:`-joined segment key.
 */
function hashlockKey(channelId: string, hashlock: string): string {
  return `${channelId}|${hashlock}`;
}

function assertLedgerState(state: RouterLedgerState): void {
  if (typeof state !== 'object' || state === null || Array.isArray(state)) {
    throw new StorageError('omnia-router ledger state is not an object', 'corrupt');
  }
  const value = (state as unknown as Record<string, unknown>).segments;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new StorageError('omnia-router ledger state is missing section "segments"', 'corrupt');
  }
  // R2-RTR-3: the hashlock index is optional (old records predate it), but a
  // present index that is not a string map is corruption, never absence.
  const index = (state as unknown as Record<string, unknown>).hashlockIndex;
  if (
    index !== undefined
    && (typeof index !== 'object' || index === null || Array.isArray(index))
  ) {
    throw new StorageError('omnia-router ledger state has an invalid section "hashlockIndex"', 'corrupt');
  }
  // R2-CON-12: same rule for the write-ahead section.
  const intents = (state as unknown as Record<string, unknown>).intents;
  if (
    intents !== undefined
    && (typeof intents !== 'object' || intents === null || Array.isArray(intents))
  ) {
    throw new StorageError('omnia-router ledger state has an invalid section "intents"', 'corrupt');
  }
}

export function createDurableRouterLedger(
  adapter: StorageAdapterWithCapabilities & CasStore,
  options: DurableRouterLedgerOptions = {},
): DurableRouterLedger {
  const snapshots: RevisionedSnapshotStore<RouterLedgerState> = createRevisionedSnapshotStore(
    adapter,
    {
      namespace: options.namespace ?? DEFAULT_NAMESPACE,
      requireAckMode: options.requireAckMode,
      empty: (): RouterLedgerState => ({ segments: {} }),
      validate: assertLedgerState,
    },
  );

  async function mutate(fn: (state: RouterLedgerState) => RouterLedgerState): Promise<void> {
    await snapshots.mutate(fn);
  }

  async function loadSegment(channelId: string, htlcId: string): Promise<SettledSegment | undefined> {
    const state = await snapshots.load();
    return state.segments[segmentKey(channelId, htlcId)];
  }

  /** R2-CON-12: the write-ahead record for a reveal, if one was taken. */
  async function loadIntent(channelId: string, htlcId: string): Promise<SettledSegment | undefined> {
    const state = await snapshots.load();
    return state.intents?.[segmentKey(channelId, htlcId)];
  }

  /**
   * R2-RTR-3: resolve `channelId|hashlock` to the segment key that recorded it.
   * Returns undefined when nothing settled under that hashlock on that channel.
   */
  async function loadHashlockKey(channelId: string, hashlock: string): Promise<string | undefined> {
    const state = await snapshots.load();
    const index = state.hashlockIndex;
    if (index !== undefined) {
      // Once the index exists it is authoritative: a segment recorded with a
      // hashlock adds its entry in the same CAS write.
      const indexed = index[hashlockKey(channelId, hashlock)];
      return indexed !== undefined && state.segments[indexed] !== undefined ? indexed : undefined;
    }
    // Legacy snapshot (written before the index): a segment that does carry a
    // hashlock is still a settlement, so scan before answering "not settled".
    // Reporting absence for a settled segment is what lets a re-route re-settle
    // the same hashlock.
    const found = Object.entries(state.segments).find(
      ([, seg]) => seg.channelId === channelId && seg.hashlock === hashlock,
    );
    return found?.[0];
  }

  return {
    async recordSettled(segment: SettledSegment): Promise<void> {
      // Short-circuit already-recorded segments: re-recording is a no-op and
      // must not advance the revision or rewrite an immutable record.
      const existing = await loadSegment(segment.channelId, segment.htlcId);
      const intent = await loadIntent(segment.channelId, segment.htlcId);
      const hashlock = segment.hashlock ?? existing?.hashlock ?? intent?.hashlock;
      // R2-RTR-3: a replay of an already-recorded segment still has to add the
      // hashlock index entry when it carries one, otherwise a re-route that
      // only knows the hashlock would miss this settlement.
      // R2-CON-12: a live write-ahead intent still has to be promoted, so it is
      // not a reason to short-circuit.
      if (
        existing
        && intent === undefined
        && (hashlock === undefined || await loadHashlockKey(segment.channelId, hashlock) !== undefined)
      ) {
        return;
      }
      await mutate((state) => {
        const key = segmentKey(segment.channelId, segment.htlcId);
        const stored = state.segments[key];
        const resolvedHashlock = hashlock ?? stored?.hashlock;
        const segments = { ...state.segments };
        const hashlockIndex = { ...(state.hashlockIndex ?? {}) };
        if (resolvedHashlock) hashlockIndex[hashlockKey(segment.channelId, resolvedHashlock)] = key;
        if (!stored) {
          // A caller that omits the hashlock keeps the old on-disk record: the
          // snapshot codec drops undefined properties.
          segments[key] = resolvedHashlock ? { ...segment, hashlock: resolvedHashlock } : segment;
        } else if (resolvedHashlock && stored.hashlock !== resolvedHashlock) {
          // Additive only — the record gains the hashlock it settled under;
          // every field written by the first record is left untouched.
          segments[key] = { ...stored, hashlock: resolvedHashlock };
        }
        const next: RouterLedgerState = {
          ...state,
          segments,
          // Keep snapshots that never saw a hashlock byte-identical to before.
          ...(resolvedHashlock !== undefined || state.hashlockIndex !== undefined
            ? { hashlockIndex }
            : {}),
        };
        // R2-CON-12: the reveal is confirmed — the write-ahead record is replaced
        // by the settled record above.
        if (next.intents?.[key] !== undefined) {
          const intents = { ...next.intents };
          delete intents[key];
          if (Object.keys(intents).length === 0) delete next.intents;
          else next.intents = intents;
        }
        return next;
      });
    },

    async beginSettled(segment: SettledSegment): Promise<void> {
      const existing = await loadSegment(segment.channelId, segment.htlcId);
      if (existing) return;
      const intent = await loadIntent(segment.channelId, segment.htlcId);
      // First write wins: the intent binds the preimage the reveal will use.
      if (intent) return;
      await mutate((state) => {
        const key = segmentKey(segment.channelId, segment.htlcId);
        if (state.segments[key] || state.intents?.[key]) return state;
        return { ...state, intents: { ...(state.intents ?? {}), [key]: segment } };
      });
    },

    async discardSettlement(channelId: string, htlcId: string): Promise<void> {
      if (await loadIntent(channelId, htlcId) === undefined) return;
      await mutate((state) => {
        const key = segmentKey(channelId, htlcId);
        if (state.intents?.[key] === undefined) return state;
        const intents = { ...state.intents };
        delete intents[key];
        const next: RouterLedgerState = { ...state };
        if (Object.keys(intents).length === 0) delete next.intents;
        else next.intents = intents;
        return next;
      });
    },

    async listSettlementIntents(): Promise<SettledSegment[]> {
      const state = await snapshots.load();
      return Object.values(state.intents ?? {});
    },

    isSettled(channelId: string, htlcId: string): Promise<boolean> {
      return loadSegment(channelId, htlcId).then((seg) => seg !== undefined);
    },

    async isSettledByHashlock(channelId: string, hashlock: string): Promise<boolean> {
      return (await loadHashlockKey(channelId, hashlock)) !== undefined;
    },

    getSettled: loadSegment,

    async listSettled(channelId?: string): Promise<SettledSegment[]> {
      const state = await snapshots.load();
      const all = Object.values(state.segments);
      if (channelId === undefined) return all;
      return all.filter((s) => s.channelId === channelId);
    },

    async markReconciled(channelId: string, htlcId: string): Promise<void> {
      await mutate((state) => {
        const key = segmentKey(channelId, htlcId);
        const existing = state.segments[key];
        if (!existing) return state;
        return {
          ...state,
          segments: { ...state.segments, [key]: { ...existing, reconciled: true } },
        };
      });
    },

    getRevision: () => snapshots.getRevision(),
    hasState: () => snapshots.hasState(),
    async getSnapshot(): Promise<RouterLedgerState> {
      return snapshots.load();
    },
  };
}