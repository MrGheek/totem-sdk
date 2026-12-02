/**
 * Durable HTLC link journal (RFC-035 B4 / RFC-078).
 *
 * The forwarder must persist the association between an incoming HTLC and the
 * outgoing HTLC it creates *before* sending the outgoing state update. If the
 * process dies after the outgoing lock is signed, a restart can still find the
 * link, reveal the preimage backwards and release liquidity.
 *
 * CAN-016: the previous layout wrote the link and the index as two independent
 * storage operations. A crash or a concurrent forward could leave the index
 * without its link (invisible to recovery) or lose an index update entirely.
 * The journal is now a single document written in one `set`, with mutations
 * serialized in-process, so the record and its index cannot disagree.
 */

import type { StorageAdapter } from '@totemsdk/core';
import type { ForwardReservation, HtlcLink, HtlcLinkJournal } from './forwarder.js';

const JOURNAL_KEY = 'omnia_relay:htlc_links_v2';

// Legacy two-write layout, read once for migration.
const LEGACY_PREFIX = 'omnia_relay:htlc_link:';
const LEGACY_INDEX_KEY = 'omnia_relay:htlc_link_index';

function legacyKeyFor(hashlock: string): string {
  return `${LEGACY_PREFIX}${hashlock.toLowerCase()}`;
}

export interface DurableHtlcLinkJournal extends HtlcLinkJournal {
  /** Every link still awaiting a backwards settlement (for restart recovery). */
  list(): Promise<HtlcLink[]>;
}

const LINK_STATUSES = new Set<string>([
  'intent',
  'pending-delivery',
  'active',
  'preimage-revealed',
  'backward-sent',
  'failed',
]);

/** OMN-214: a stored entry must look like an HTLC link before it is trusted. */
function isHtlcLink(value: unknown): value is HtlcLink {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const link = value as Record<string, unknown>;
  if (typeof link.hashlock !== 'string' || link.hashlock.length === 0) return false;
  for (const key of ['inChannelId', 'inHtlcId', 'via']) {
    if (typeof link[key] !== 'string' || (link[key] as string).length === 0) return false;
  }
  // A final-hop link has no outgoing channel or HTLC yet, but both fields must
  // still be strings so an intent, a final hop and a signed link stay
  // distinguishable.
  if (typeof link.outChannelId !== 'string') return false;
  if (typeof link.outHtlcId !== 'string') return false;
  if (link.status !== undefined && !LINK_STATUSES.has(link.status as string)) return false;
  return true;
}

/**
 * OMN-214: an unreadable document is corruption, not an empty journal.
 *
 * Treating it as empty let the next `record()` overwrite every outstanding
 * obligation. Corruption now throws, and because the read happens before any
 * write in every mutator, a failed read never reaches `storage.set`.
 */
function readLinks(value: unknown, context: string): HtlcLink[] {
  if (!Array.isArray(value)) {
    throw new Error(`Omnia relay link journal is corrupt: ${context} is not a link list`);
  }
  return value.map((entry, index) => {
    if (!isHtlcLink(entry)) {
      throw new Error(`Omnia relay link journal is corrupt: ${context} entry ${index} is not an HTLC link`);
    }
    return entry;
  });
}

/**
 * Storage-backed link journal. `storage` may be any `StorageAdapter`
 * (in-memory, JSON file, SQLite) so the host can share its durable store.
 */
export function createDurableHtlcLinkJournal(storage: StorageAdapter): DurableHtlcLinkJournal {
  // Serializes read-modify-write cycles within this process. Cross-process
  // concurrency needs a storage-level transaction; this closes the realistic
  // single-relay case and is matched by the idempotency check below.
  let tail: Promise<unknown> = Promise.resolve();
  const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };

  const readAll = async (): Promise<HtlcLink[]> => {
    const stored = await storage.get<unknown>(JOURNAL_KEY);
    if (stored !== null && stored !== undefined) {
      // A present-but-unreadable document is corruption; never migrate or
      // overwrite it (OMN-214).
      return readLinks(stored, 'journal document');
    }

    // Absent key: lazy migration from the legacy two-write layout, if any.
    const index = await storage.get<unknown>(LEGACY_INDEX_KEY);
    if (index === null || index === undefined) return [];
    if (!Array.isArray(index) || index.some((id) => typeof id !== 'string')) {
      throw new Error('Omnia relay link journal is corrupt: legacy index is not a hashlock list');
    }
    const records = await Promise.all(index.map((id) => storage.get<unknown>(legacyKeyFor(id))));
    const legacy: HtlcLink[] = [];
    for (const [position, record] of records.entries()) {
      if (record === null || record === undefined) continue;
      if (!isHtlcLink(record)) {
        throw new Error(
          `Omnia relay link journal is corrupt: legacy record for ${index[position]} is not an HTLC link`,
        );
      }
      legacy.push(record);
    }
    if (legacy.length > 0) await storage.set(JOURNAL_KEY, legacy);
    return legacy;
  };

  const writeAll = async (links: HtlcLink[]): Promise<void> => {
    await storage.set(JOURNAL_KEY, links);
  };

  const sameHashlock = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

  return {
    get(hashlock: string): Promise<HtlcLink | undefined> {
      return serialized(async () => {
        const all = await readAll();
        return all.find((link) => sameHashlock(link.hashlock, hashlock));
      });
    },

    /**
     * OMN-084: check uniqueness and write the intent in one critical section.
     * Unlike `record`, this never upserts — an existing link means the
     * reservation is refused.
     *
     * R2-RTR-4: a `failed` link is a terminal tombstone from a forward that never
     * signed an outgoing HTLC. It holds no obligation, so it is replaced rather
     * than treated as a duplicate; otherwise one transient failure would block
     * the hashlock forever.
     */
    reserve(link: HtlcLink): Promise<ForwardReservation> {
      return serialized(async () => {
        const hashlock = link.hashlock?.toLowerCase();
        if (!hashlock) {
          throw new Error('cannot journal an HTLC link without a hashlock');
        }
        const all = await readAll();
        const live = all.filter(
          (existing) => !(sameHashlock(existing.hashlock, hashlock) && existing.status === 'failed'),
        );

        const byHashlock = live.find((existing) => sameHashlock(existing.hashlock, hashlock));
        if (byHashlock) return { ok: false, reason: 'hashlock', existing: byHashlock };

        const byIncoming = live.find(
          (existing) =>
            existing.inChannelId === link.inChannelId && existing.inHtlcId === link.inHtlcId,
        );
        if (byIncoming) return { ok: false, reason: 'incoming', existing: byIncoming };

        const reserved: HtlcLink = { ...link, hashlock };
        await writeAll([...live, reserved]);
        return { ok: true, link: reserved };
      });
    },

    record(link: HtlcLink): Promise<void> {
      return serialized(async () => {
        const hashlock = link.hashlock?.toLowerCase();
        if (!hashlock) {
          throw new Error('cannot journal an HTLC link without a hashlock');
        }
        const all = await readAll();
        // Upsert: the hashlock is the idempotency key, so a retried forward
        // replaces its intent instead of creating a second outgoing obligation.
        const next = all.filter((existing) => !sameHashlock(existing.hashlock, hashlock));
        next.push({ ...link, hashlock });
        await writeAll(next);
      });
    },

    getByIncoming(params: {
      inChannelId: string;
      inHtlcId: string;
    }): Promise<HtlcLink | undefined> {
      return serialized(async () => {
        const all = await readAll();
        return all.find((link) =>
          link.inChannelId === params.inChannelId && link.inHtlcId === params.inHtlcId);
      });
    },

    remove(hashlock: string): Promise<void> {
      return serialized(async () => {
        const all = await readAll();
        await writeAll(all.filter((link) => !sameHashlock(link.hashlock, hashlock)));
      });
    },

    list(): Promise<HtlcLink[]> {
      return serialized(readAll);
    },
  };
}
