/**
 * Durable quote ledger backed by `@totemsdk/storage` (R2-LSP-3/4/6/10).
 *
 * The in-memory ledger is the default and is enough to enforce admission
 * concurrency inside one process, but a provider that restarts loses two things
 * that matter for capacity accounting:
 *
 *  - the quote -> channel binding (`commit`), so a channel that settles after a
 *    restart can never be released and its capacity is leaked forever
 *    (R2-LSP-3/R2-LSP-4);
 *  - the reservation TTLs, so nothing ever reclaims them (R2-LSP-6).
 *
 * This ledger stores one record per reservation in a CAS-capable storage
 * adapter. Every state transition is a single `conditionalUpdate`, which is
 * what makes `consume` / `release` / `commit` atomic for one record without a
 * process-wide lock. `outstanding` deliberately has no cached counter: a
 * counter is a second source of truth that drifts after a crash, while a scan
 * over reservations, pruned by the facade before each reservation, is exact.
 *
 * Storage is injected. There is no local file, database or `Map` pretending to
 * be durable here; `MemoryStore` is accepted only when the caller explicitly
 * asks for volatile writes (tests/scratch), because the default policy requires
 * a durable acknowledgement and `assertCapabilities` then fails closed.
 */
import {
  assertCapabilities,
  Namespace,
  type CasStore,
  type StorageAdapterWithCapabilities,
  type WriteAckMode,
} from '@totemsdk/storage';
import type {
  ConsumeReservationResult,
  OmniaLspQuoteLedger,
  OmniaLspQuoteReservation,
  QuoteReservationState,
} from './ledger.js';

const RECORD_VERSION = 1;
const RESERVATION_PREFIX = 'reservation:';
const DEFAULT_NAMESPACE = 'totem_omnia_lsp_quotes:v1:';

/**
 * On-the-wire form of a reservation. `amountUnits` is a decimal integer string
 * rather than a bigint so the record is JSON-clean for every adapter (the
 * storage codec can carry bigints, but not every backend preserves them).
 */
interface StoredReservation {
  version: typeof RECORD_VERSION;
  quoteId: string;
  providerId: string;
  tokenId: string;
  amount: string;
  amountUnits: string;
  expiresAt: number;
  state: QuoteReservationState;
  channelId?: string;
  updatedAt: number;
}

export interface CreateStorageQuoteLedgerOptions {
  /** CAS-capable storage adapter (`@totemsdk/storage` `/sqlite`, `/sqlite-sync`, `/fs`, `/idb`, `/memory`). */
  adapter: StorageAdapterWithCapabilities & CasStore;
  /** Key namespace prefix. Default `totem_omnia_lsp_quotes:v1:`. */
  namespace?: string;
  /**
   * Required write acknowledgement. Default `durably-acknowledged`: a capacity
   * ledger that acknowledges buffered writes would forget reservations on a
   * crash, which is exactly the leak this ledger is for. Pass `volatile` only
   * for `MemoryStore` in tests.
   */
  requireAckMode?: WriteAckMode;
}

function isReservationState(value: unknown): value is QuoteReservationState {
  return value === 'reserved' || value === 'committed' || value === 'released';
}

/**
 * Decode a stored record. Corruption is surfaced, never treated as absence: a
 * reservation that cannot be read must not silently become "no capacity used".
 */
function decode(raw: unknown, quoteId: string): OmniaLspQuoteReservation | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object') {
    throw new Error(`quote reservation ${quoteId} is corrupt: record is not an object`);
  }
  const record = raw as Partial<StoredReservation>;
  if (record.version !== RECORD_VERSION) {
    throw new Error(
      `quote reservation ${quoteId} is corrupt: unsupported record version ${String(record.version)}`,
    );
  }
  if (!isReservationState(record.state)) {
    throw new Error(`quote reservation ${quoteId} is corrupt: invalid state`);
  }
  if (typeof record.amountUnits !== 'string' || !/^\d+$/.test(record.amountUnits)) {
    throw new Error(`quote reservation ${quoteId} is corrupt: invalid amountUnits`);
  }
  if (
    typeof record.providerId !== 'string'
    || typeof record.tokenId !== 'string'
    || typeof record.amount !== 'string'
    || typeof record.expiresAt !== 'number'
    || typeof record.updatedAt !== 'number'
  ) {
    throw new Error(`quote reservation ${quoteId} is corrupt: missing fields`);
  }
  if (record.channelId !== undefined && typeof record.channelId !== 'string') {
    throw new Error(`quote reservation ${quoteId} is corrupt: invalid channelId`);
  }
  return {
    quoteId,
    providerId: record.providerId,
    tokenId: record.tokenId,
    amount: record.amount,
    amountUnits: BigInt(record.amountUnits),
    expiresAt: record.expiresAt,
    state: record.state,
    ...(record.channelId !== undefined ? { channelId: record.channelId } : {}),
    updatedAt: record.updatedAt,
  };
}

function encode(entry: OmniaLspQuoteReservation): StoredReservation {
  return {
    version: RECORD_VERSION,
    quoteId: entry.quoteId,
    providerId: entry.providerId,
    tokenId: entry.tokenId,
    amount: entry.amount,
    amountUnits: entry.amountUnits.toString(),
    expiresAt: entry.expiresAt,
    state: entry.state,
    ...(entry.channelId !== undefined ? { channelId: entry.channelId } : {}),
    updatedAt: entry.updatedAt,
  };
}

export function createStorageQuoteLedger(
  options: CreateStorageQuoteLedgerOptions,
): OmniaLspQuoteLedger {
  const { adapter } = options;
  // Fail closed when a durable guarantee is requested but the adapter cannot
  // provide it (no CAS, or only volatile acknowledgements).
  assertCapabilities(adapter, {
    acknowledge: options.requireAckMode ?? 'durably-acknowledged',
    conditional: true,
  });

  const ns = new Namespace(adapter, options.namespace ?? DEFAULT_NAMESPACE);
  const recordKey = (quoteId: string) => `${RESERVATION_PREFIX}${quoteId}`;
  const casKey = (quoteId: string) => ns.prefix + recordKey(quoteId);

  async function read(quoteId: string): Promise<OmniaLspQuoteReservation | null> {
    return decode(await ns.get<unknown>(recordKey(quoteId)), quoteId);
  }

  /** Every readable reservation. Expired ones are included until `prune`. */
  async function list(): Promise<OmniaLspQuoteReservation[]> {
    const entries: OmniaLspQuoteReservation[] = [];
    for (const key of await ns.keys()) {
      if (!key.startsWith(RESERVATION_PREFIX)) continue;
      const entry = decode(await ns.get<unknown>(key), key.slice(RESERVATION_PREFIX.length));
      if (entry) entries.push(entry);
    }
    return entries;
  }

  return {
    async reserve(entry) {
      const result = await adapter.conditionalUpdate<StoredReservation | null>(
        casKey(entry.quoteId),
        (current) => (current === null || current === undefined
          ? { next: encode(entry) }
          : { abort: 'exists' }),
      );
      if (!result.applied) {
        throw new Error(`quote ${entry.quoteId} is already reserved`);
      }
    },

    async consume(quoteId, now = Date.now()): Promise<ConsumeReservationResult> {
      let outcome: ConsumeReservationResult = 'already-consumed';
      const result = await adapter.conditionalUpdate<StoredReservation | null>(
        casKey(quoteId),
        (current) => {
          const entry = decode(current, quoteId);
          if (!entry) {
            outcome = 'unknown';
            return { abort: 'unknown' };
          }
          if (entry.state !== 'reserved') {
            outcome = 'already-consumed';
            return { abort: 'final' };
          }
          if (entry.expiresAt <= now) {
            // Leave the record for `prune`; the caller must not be able to
            // revive an elapsed reservation by consuming it.
            outcome = 'expired';
            return { abort: 'expired' };
          }
          outcome = 'consumed';
          return { next: encode({ ...entry, state: 'committed', updatedAt: now }) };
        },
      );
      return result.applied ? 'consumed' : outcome;
    },

    async release(quoteId, now = Date.now()) {
      await adapter.conditionalUpdate<StoredReservation | null>(casKey(quoteId), (current) => {
        const entry = decode(current, quoteId);
        if (!entry) return { abort: 'unknown' };
        if (entry.state === 'reserved') {
          return { next: encode({ ...entry, state: 'released', updatedAt: now }) };
        }
        if (entry.state === 'committed' && entry.channelId === undefined) {
          // OMN-185: a failed open did not fund anything; make the quote
          // redeemable again instead of burning it.
          return { next: encode({ ...entry, state: 'reserved', updatedAt: now }) };
        }
        return { abort: 'final' };
      });
    },

    async commit(quoteId, channelId, now = Date.now()) {
      await adapter.conditionalUpdate<StoredReservation | null>(casKey(quoteId), (current) => {
        const entry = decode(current, quoteId);
        if (!entry || entry.state !== 'committed') return { abort: 'not-committed' };
        return { next: encode({ ...entry, channelId, updatedAt: now }) };
      });
    },

    async releaseChannel(channelId, now = Date.now()) {
      // No channel index: the index is a second write that can fail after the
      // commit and would then hide the reservation from this release forever.
      // A scan over pruned reservations is exact and small.
      const matches = (await list()).filter(
        (entry) => entry.state === 'committed' && entry.channelId === channelId,
      );
      for (const match of matches) {
        await adapter.conditionalUpdate<StoredReservation | null>(
          casKey(match.quoteId),
          (current) => {
            const entry = decode(current, match.quoteId);
            if (!entry || entry.state !== 'committed' || entry.channelId !== channelId) {
              return { abort: 'changed' };
            }
            return { next: encode({ ...entry, state: 'released', updatedAt: now }) };
          },
        );
      }
    },

    async outstanding(tokenId, providerId, now = Date.now()) {
      let total = 0n;
      for (const entry of await list()) {
        if (entry.tokenId !== tokenId || entry.providerId !== providerId) continue;
        if (entry.state === 'committed') {
          total += entry.amountUnits;
          continue;
        }
        if (entry.state !== 'reserved' || entry.expiresAt <= now) continue;
        total += entry.amountUnits;
      }
      return total;
    },

    async prune(now = Date.now()) {
      for (const entry of await list()) {
        const droppable = entry.state === 'released'
          || (entry.state === 'reserved' && entry.expiresAt <= now);
        if (!droppable) continue;
        if (entry.state === 'reserved') {
          // CAS the expiry to `released` before deleting: a concurrent
          // `consume` then sees a final record and cannot commit a reservation
          // this loop is about to remove. `released` is terminal.
          await adapter.conditionalUpdate<StoredReservation | null>(
            casKey(entry.quoteId),
            (current) => {
              const latest = decode(current, entry.quoteId);
              if (!latest || latest.state !== 'reserved' || latest.expiresAt > now) {
                return { abort: 'changed' };
              }
              return { next: encode({ ...latest, state: 'released', updatedAt: now }) };
            },
          );
        }
        const current = await read(entry.quoteId);
        if (current && current.state === 'released') {
          await ns.remove(recordKey(entry.quoteId));
        }
      }
    },
  };
}
