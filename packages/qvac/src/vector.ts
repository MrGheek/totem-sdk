/**
 * @module @totemsdk/qvac/vector
 *
 * RFC-089 V1 — host-only vector-index client for `@qvac/sdk@0.25.x`.
 *
 * 0.25 replaces the `rag*` functions with live `VectorIndex` handles. A handle
 * outlives one `invoke()`, so this module owns a registry keyed by `indexId`
 * and exposes validated add/search/remove/write/dispose wrappers. It is a
 * storage engine, not the retrieval domain: documents, workspace metadata and
 * rights stay in Totem (see RFC-089 §4).
 *
 * The SDK is injected structurally, like the inference and training adapters.
 */

import {
  VECTOR_ID_RESERVED,
  type CreateVectorIndexParams,
  type LoadVectorIndexParams,
  type QvacVectorSdkLike,
  type VectorId,
  type VectorIndex,
  type VectorIndexAddParams,
  type VectorIndexHit,
  type VectorIndexOperation,
  type VectorIndexSearchParams,
  type VectorIndexStorage,
  type VectorIndexWriteParams,
} from './vendor/qvac-vector.js';

export type {
  CreateVectorIndexParams,
  LoadVectorIndexParams,
  QvacVectorSdkLike,
  VectorId,
  VectorIndex,
  VectorIndexAddParams,
  VectorIndexHit,
  VectorIndexSearchParams,
  VectorIndexStorage,
  VectorIndexWriteParams,
} from './vendor/qvac-vector.js';
export { VECTOR_ID_RESERVED } from './vendor/qvac-vector.js';

export interface QvacVectorClientOptions {
  readonly sdk?: QvacVectorSdkLike;
  readonly sdkLoader?: () => Promise<QvacVectorSdkLike> | QvacVectorSdkLike;
  readonly onLog?: (level: string, message: string, context?: unknown) => void;
}

export interface VectorIndexInfo {
  readonly indexId: string;
  readonly dim: number;
  readonly storage?: VectorIndexStorage;
  readonly length: number;
}

export interface QvacVectorClient {
  readonly providerId: 'qvac';
  create(input: CreateVectorIndexParams): Promise<VectorIndex>;
  load(input: LoadVectorIndexParams): Promise<VectorIndex>;
  get(indexId: string): VectorIndex | undefined;
  require(indexId: string): VectorIndex;
  list(): readonly VectorIndexInfo[];
  // These return the SDK's pending operation so `requestId` survives and the
  // call can be targeted with `cancel({ requestId })`.
  add(indexId: string, params: VectorIndexAddParams): VectorIndexOperation<{ length: number }>;
  search(
    indexId: string,
    params: VectorIndexSearchParams,
  ): VectorIndexOperation<VectorIndexHit[] | VectorIndexHit[][]>;
  remove(indexId: string, params: { ids: readonly VectorId[] }): VectorIndexOperation<boolean[]>;
  contains(indexId: string, params: { ids: readonly VectorId[] }): VectorIndexOperation<boolean[]>;
  write(indexId: string, params: VectorIndexWriteParams): VectorIndexOperation<{ path: string }>;
  dispose(indexId: string): Promise<boolean>;
  disposeAll(): Promise<void>;
  cancel(requestId: string): Promise<void>;
}

const MAX_VECTOR_ID = 18_446_744_073_709_551_615n;

export function createQvacVectorClient(options: QvacVectorClientOptions = {}): QvacVectorClient {
  const log = options.onLog ?? (() => {});
  const registry = new Map<string, VectorIndex>();
  let sdkRef: QvacVectorSdkLike | undefined = options.sdk;

  async function resolveSdk(): Promise<QvacVectorSdkLike> {
    if (sdkRef) return sdkRef;
    if (!options.sdkLoader) {
      throw new Error(
        'qvac/vector: no sdk or sdkLoader was provided — inject the native @qvac/sdk 0.25 runtime (host-only API)',
      );
    }
    sdkRef = await options.sdkLoader();
    return sdkRef;
  }

  function register(handle: VectorIndex, source: string): VectorIndex {
    if (!handle || typeof handle.indexId !== 'string' || handle.indexId.length === 0) {
      throw new Error(`qvac/vector: ${source} returned no indexId`);
    }
    if (registry.has(handle.indexId)) {
      // A provider that reuses an id would make the registry ambiguous; drop the
      // new handle rather than replacing the live one.
      void Promise.resolve(handle.dispose?.()).catch(() => undefined);
      throw new Error(`qvac/vector: duplicate indexId '${handle.indexId}' from provider`);
    }
    registry.set(handle.indexId, handle);
    log('debug', `qvac vector index ${source}`, { indexId: handle.indexId, dim: handle.dim });
    return handle;
  }

  const client: QvacVectorClient = {
    providerId: 'qvac',

    async create(input) {
      if (!input || typeof input !== 'object') {
        throw new Error('qvac/vector: create requires { dim, storage? }');
      }
      assertDimension(input.dim);
      const sdk = await resolveSdk();
      const handle = await sdk.createVectorIndex(input);
      return register(handle, 'create');
    },

    async load(input) {
      if (!input || typeof input.path !== 'string' || input.path.length === 0) {
        throw new Error('qvac/vector: load requires a snapshot path');
      }
      const sdk = await resolveSdk();
      const handle = await sdk.loadVectorIndex(input);
      return register(handle, 'load');
    },

    get(indexId) {
      return registry.get(indexId);
    },

    require(indexId) {
      const handle = registry.get(indexId);
      if (!handle) throw new Error(`qvac/vector: unknown index '${indexId}'`);
      return handle;
    },

    list() {
      return [...registry.values()].map((handle) => ({
        indexId: handle.indexId,
        dim: handle.dim,
        ...(handle.storage !== undefined ? { storage: handle.storage } : {}),
        length: handle.length,
      }));
    },

    add(indexId, params) {
      const handle = client.require(indexId);
      assertIds(params?.ids, true);
      assertVectors(params?.vectors, params?.ids, handle.dim);
      return handle.add({ ids: params.ids, vectors: params.vectors });
    },

    search(indexId, params) {
      const handle = client.require(indexId);
      assertSearch(params, handle.dim);
      return handle.search(params);
    },

    remove(indexId, params) {
      const handle = client.require(indexId);
      assertIds(params?.ids, false);
      return handle.remove({ ids: params.ids });
    },

    contains(indexId, params) {
      const handle = client.require(indexId);
      assertIds(params?.ids, false);
      return handle.contains({ ids: params.ids });
    },

    write(indexId, params) {
      const handle = client.require(indexId);
      if (!params || typeof params.path !== 'string' || params.path.length === 0) {
        throw new Error('qvac/vector: write requires a snapshot path');
      }
      return handle.write({ path: params.path });
    },

    async dispose(indexId) {
      const handle = registry.get(indexId);
      if (!handle) return false;
      try {
        await handle.dispose();
      } finally {
        registry.delete(indexId);
      }
      return true;
    },

    async disposeAll() {
      const handles = [...registry.values()];
      registry.clear();
      // Wrap each call so a synchronous throw in one handle does not skip the
      // others; every handle still gets a dispose attempt.
      const failures = await Promise.allSettled(
        handles.map(async (handle) => handle.dispose()),
      );
      const rejected = failures.find((result) => result.status === 'rejected');
      if (rejected && rejected.status === 'rejected') throw rejected.reason;
    },

    async cancel(requestId) {
      if (typeof requestId !== 'string' || requestId.length === 0) {
        throw new Error('qvac/vector: cancel requires a requestId');
      }
      const sdk = await resolveSdk();
      if (typeof sdk.cancel !== 'function') {
        throw new Error('qvac/vector: the injected SDK does not expose cancel({ requestId })');
      }
      await sdk.cancel({ requestId });
    },
  };

  return client;
}

function assertDimension(dim: unknown): asserts dim is number {
  if (typeof dim !== 'number' || !Number.isInteger(dim) || dim <= 0) {
    throw new Error('qvac/vector: create requires a positive integer dimension');
  }
}

function assertIds(ids: unknown, unique: boolean): asserts ids is readonly VectorId[] {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new Error('qvac/vector: ids must be a non-empty array');
  }
  const seen = new Set<string>();
  for (const id of ids) {
    const text = String(id);
    if (!/^\d+$/.test(text)) {
      throw new Error(`qvac/vector: id must be an unsigned 64-bit integer, got '${text}'`);
    }
    const value = BigInt(text);
    if (value < 0n || value >= MAX_VECTOR_ID) {
      throw new Error(`qvac/vector: id ${text} is reserved or out of range`);
    }
    if (unique) {
      if (seen.has(text)) throw new Error(`qvac/vector: duplicate id ${text} in one batch`);
      seen.add(text);
    }
  }
}

function assertVectors(vectors: unknown, ids: readonly VectorId[], dim: number): asserts vectors is readonly (readonly number[])[] {
  if (!Array.isArray(vectors)) throw new Error('qvac/vector: vectors must be an array');
  if (vectors.length !== ids.length) {
    throw new Error(`qvac/vector: ${vectors.length} vectors for ${ids.length} ids`);
  }
  for (let i = 0; i < vectors.length; i++) {
    const row = vectors[i];
    if (!Array.isArray(row) || row.length !== dim) {
      throw new Error(`qvac/vector: vector ${i} does not have dimension ${dim}`);
    }
    for (const value of row) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`qvac/vector: vector ${i} contains a non-finite component`);
      }
    }
  }
}

function assertSearch(params: VectorIndexSearchParams, dim: number): void {
  if (!params || typeof params.k !== 'number' || !Number.isInteger(params.k) || params.k <= 0) {
    throw new Error('qvac/vector: search requires a positive integer k');
  }
  if ('query' in params) {
    assertVectorRow(params.query, dim, 'query');
    return;
  }
  if ('queries' in params) {
    if (!Array.isArray(params.queries) || params.queries.length === 0) {
      throw new Error('qvac/vector: queries must be a non-empty array');
    }
    for (let i = 0; i < params.queries.length; i++) {
      assertVectorRow(params.queries[i], dim, `query ${i}`);
    }
    return;
  }
  throw new Error('qvac/vector: search requires query or queries');
}

function assertVectorRow(row: unknown, dim: number, label: string): void {
  if (!Array.isArray(row) || row.length !== dim) {
    throw new Error(`qvac/vector: ${label} does not have dimension ${dim}`);
  }
  for (const value of row) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`qvac/vector: ${label} contains a non-finite component`);
    }
  }
}
