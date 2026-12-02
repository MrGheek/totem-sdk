import { SyncSqliteStore } from '@totemsdk/storage/sqlite-sync';

/**
 * Durable Map facade for host state (factories, virtual channels, splices,
 * VTXOs, pools). Backed by `@totemsdk/storage/sqlite-sync` (same `totemsdk_kv`
 * table + versioned codec as the channel/operation stores).
 *
 * Values are plain objects/arrays/bigints/Uint8Arrays. Runtime-only handles
 * (`localSigner`, signer/lease/swarm objects) are stripped; Map/Set/Date are
 * explicitly tagged so they round-trip. A function anywhere else is dropped
 * rather than persisted (never serialise authority material by accident).
 */

export const HOST_STATE_FORMAT_KEY = 'omnia:store:host-state:format';
export const HOST_STATE_FORMAT = 1;

/**
 * OMN-173: the durable host keyspace is flat, so a namespace must never be a
 * prefix of another one — `omnia:vtxo:` used to swallow every
 * `omnia:vtxo:pool:` / `omnia:vtxo:receipt:` record and report pools and
 * receipts as VTXOs. These are the disjoint replacements plus the legacy
 * prefixes they replace (migrated on first open).
 */
export const LEGACY_HOST_NAMESPACES: ReadonlyArray<readonly [from: string, to: string]> = [
  ['omnia:vtxo:pool:', 'omnia:vtxo-pool:'],
  ['omnia:vtxo:receipt:', 'omnia:vtxo-receipt:'],
  ['omnia:pool:position:', 'omnia:pool-position:'],
];

/** Every durable namespace this host opens, in the post-OMN-173 disjoint form. */
export const HOST_NAMESPACES = {
  factories: 'omnia:factory:',
  spliceProposals: 'omnia:splice:proposal:',
  spliceAcceptances: 'omnia:splice:acceptance:',
  // R2-CON-8: the OMN-076/OMN-203 journal for a mined (possibly unpublished)
  // splice. It must outlive the process or an interrupted broadcast cannot be
  // finished after a restart.
  pendingSplices: 'omnia:splice:pending:',
  vtxoPools: 'omnia:vtxo-pool:',
  vtxos: 'omnia:vtxo:',
  vtxoReceipts: 'omnia:vtxo-receipt:',
  pools: 'omnia:pool:',
  poolPositions: 'omnia:pool-position:',
  // R2-HOST-3: an OMN-172 pending close is chain evidence that outlives the
  // process. Keeping it only in memory stranded every `closing_mutual` channel
  // on restart, because nothing ever re-asked the chain about the settlement.
  pendingSettlements: 'omnia:pending-settlement:',
  pendingFactoryCloses: 'omnia:pending-factory-close:',
  // R2-CON-11: the OMN-049 consumed one-time WOTS leaf registry. Keeping it in
  // memory made cross-submission leaf reuse undetectable; a restart forgot
  // every leaf the node had already spent.
  consumedSigningLeaves: 'omnia:signing-leaf:',
} as const;

/**
 * OMN-173: move records written under an overlapping legacy prefix to their
 * disjoint namespace. Idempotent: a key that was already migrated is gone, and
 * an existing target record wins over the legacy copy.
 */
export function migrateLegacyHostNamespaces(kv: SyncSqliteStore): number {
  const stores = migrationStores as WeakSet<object>;
  if (stores.has(kv)) return 0;
  stores.add(kv);
  let moved = 0;
  for (const key of kv.keys()) {
    for (const [from, to] of LEGACY_HOST_NAMESPACES) {
      if (!key.startsWith(from)) continue;
      const id = key.slice(from.length);
      const target = to + id;
      if (!kv.has(target)) kv.set(target, kv.get(key));
      kv.remove(key);
      moved += 1;
      break;
    }
  }
  return moved;
}

const registeredNamespaces = new Set<string>();
const migrationStores = new WeakSet<object>();

function normalizeNamespace(namespace: string): string {
  if (!namespace) throw new Error('PersistentMap namespace must not be empty');
  return namespace.endsWith(':') ? namespace : `${namespace}:`;
}

/**
 * OMN-173: refuse a namespace that overlaps another. Prefix matching over one
 * keyspace is only sound when no namespace is a prefix of another, and a future
 * map must fail loudly rather than silently merge two record types.
 */
function assertDisjointNamespace(namespace: string): void {
  for (const existing of registeredNamespaces) {
    if (existing === namespace) return;
    if (namespace.startsWith(existing) || existing.startsWith(namespace)) {
      throw new Error(
        `PersistentMap namespace '${namespace}' overlaps '${existing}': durable host namespaces must be disjoint`,
      );
    }
  }
  registeredNamespaces.add(namespace);
}

const EPHEMERAL_KEYS = new Set([
  'localSigner',
  'signer',
  'leaseProvider',
  'signerPort',
  'swarm',
  'routing',
]);

type Encoded =
  | null
  | string
  | number
  | boolean
  | bigint
  | Uint8Array
  | Encoded[]
  | { [key: string]: Encoded }
  | { $map: Array<[string, Encoded]> }
  | { $set: Encoded[] }
  | { $date: string };

function encode(value: unknown, seen = new WeakSet<object>()): Encoded {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'function') return null;
  if (value instanceof Uint8Array) return value;
  if (value instanceof Date) return { $date: value.toISOString() };
  if (Array.isArray(value)) {
    return value.map((item) => encode(item, seen));
  }
  if (value instanceof Map) {
    const entries: Array<[string, Encoded]> = [];
    for (const [key, item] of value.entries()) entries.push([String(key), encode(item, seen)]);
    return { $map: entries };
  }
  if (value instanceof Set) {
    return { $set: Array.from(value.values(), (item) => encode(item, seen)) };
  }
  if (typeof value === 'object') {
    if (seen.has(value as object)) throw new Error('cannot persist cyclic host state');
    seen.add(value as object);
    const out: Record<string, Encoded> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (EPHEMERAL_KEYS.has(key) || item === undefined || typeof item === 'function') continue;
      out[key] = encode(item, seen);
    }
    seen.delete(value as object);
    return out;
  }
  return null;
}

function decode(value: Encoded): unknown {
  if (value === null) return null;
  if (
    typeof value === 'bigint' ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return value.map(decode);
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (Array.isArray(record['$map'])) {
      return new Map(
        (record['$map'] as Array<[string, Encoded]>).map(([key, item]) => [key, decode(item)]),
      );
    }
    if (Array.isArray(record['$set'])) {
      return new Set((record['$set'] as Encoded[]).map(decode));
    }
    if (typeof record['$date'] === 'string') return new Date(record['$date']);
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) out[key] = decode(item as Encoded);
    return out;
  }
  return value;
}

function iterator<T>(values: T[]): MapIterator<T> {
  let index = 0;
  return {
    next(): IteratorResult<T> {
      if (index >= values.length) return { done: true, value: undefined };
      return { done: false, value: values[index++] };
    },
    [Symbol.iterator](): MapIterator<T> {
      return this;
    },
    [Symbol.dispose](): void {
      index = values.length;
    },
  };
}

export class PersistentMap<V> extends Map<string, V> {
  private readonly namespace: string;

  constructor(
    private readonly kv: SyncSqliteStore,
    namespace: string,
  ) {
    super();
    this.namespace = normalizeNamespace(namespace);
    assertDisjointNamespace(this.namespace);
    const format = kv.get<number>(HOST_STATE_FORMAT_KEY);
    if (format !== null && format !== HOST_STATE_FORMAT) {
      throw new Error(
        `Unsupported omnia-host state format ${format} (this build supports ${HOST_STATE_FORMAT}) — refusing to open`,
      );
    }
    if (format === null) kv.set(HOST_STATE_FORMAT_KEY, HOST_STATE_FORMAT);
    // OMN-173: rewrite any records left under an overlapping legacy prefix.
    migrateLegacyHostNamespaces(kv);
  }

  private key(id: string): string {
    return this.namespace + id;
  }

  private keysInNamespace(): string[] {
    return this.kv.keys().filter((key) => key.startsWith(this.namespace));
  }

  override get(id: string): V | undefined {
    const raw = this.kv.get<Encoded>(this.key(id));
    return raw === null ? undefined : (decode(raw) as V);
  }

  /**
   * OMN-178: compare-and-set. Callers that read a record, await external
   * evidence and then write it back must prove the record did not move. The
   * read and the write happen in one synchronous step, so no other mutation can
   * interleave.
   */
  compareAndSet(id: string, matches: (current: V | undefined) => boolean, value: V): boolean {
    const current = this.get(id);
    if (!matches(current)) return false;
    this.set(id, value);
    return true;
  }

  override set(id: string, value: V): this {
    this.kv.set(this.key(id), encode(value));
    return this;
  }

  override has(id: string): boolean {
    return this.kv.has(this.key(id));
  }

  override delete(id: string): boolean {
    return this.kv.remove(this.key(id));
  }

  override clear(): void {
    for (const key of this.keysInNamespace()) this.kv.remove(key);
  }

  override get size(): number {
    return this.keysInNamespace().length;
  }

  override keys(): MapIterator<string> {
    return iterator(this.keysInNamespace().map((key) => key.slice(this.namespace.length)));
  }

  override values(): MapIterator<V> {
    return iterator(Array.from(this.entries(), ([, value]) => value));
  }

  override entries(): MapIterator<[string, V]> {
    return iterator(
      this.keysInNamespace().map((key) => [
        key.slice(this.namespace.length),
        decode(this.kv.get<Encoded>(key)!) as V,
      ]),
    );
  }

  override [Symbol.iterator](): MapIterator<[string, V]> {
    return this.entries();
  }

  override forEach(callbackfn: (value: V, key: string, map: Map<string, V>) => void): void {
    for (const [key, value] of this.entries()) callbackfn(value, key, this);
  }
}
