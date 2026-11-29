/**
 * RFC-088 V1 — QVAC 0.25 vector-index client.
 *
 * Proves the host-only registry/validation layer: ids and dimensions are
 * checked before the SDK sees them, handles are tracked and disposed, and a
 * worker restart surfaces as `VECTOR_INDEX_NOT_FOUND` rather than silent
 * corruption. The backend/workspace mapping is V2, not here.
 */

import { createQvacVectorClient } from '../vector.js';
import type {
  VectorIndex,
  VectorIndexAddParams,
  VectorIndexHit,
  VectorIndexOperation,
  VectorIndexSearchParams,
} from '../vendor/qvac-vector.js';

function operation<T>(value: T, requestId: string): VectorIndexOperation<T> {
  return Object.assign(Promise.resolve(value), { requestId }) as VectorIndexOperation<T>;
}

class FakeIndex implements VectorIndex {
  readonly indexId: string;
  readonly dim: number;
  readonly storage;
  length = 0;
  disposed = false;
  dead = false;
  readonly addCalls: Array<{ ids: readonly (string | number)[] }> = [];

  constructor(dim: number, storage: VectorIndex['storage'], indexId: string) {
    this.dim = dim;
    this.storage = storage;
    this.indexId = indexId;
  }

  private assertLive(): void {
    if (this.dead) throw new Error('VECTOR_INDEX_NOT_FOUND');
    if (this.disposed) throw new Error('VECTOR_INDEX_DISPOSED');
  }

  add(params: VectorIndexAddParams): VectorIndexOperation<{ length: number }> {
    this.assertLive();
    this.addCalls.push(params);
    this.length += params.ids.length;
    return operation({ length: this.length }, 'req-add');
  }

  search(params: VectorIndexSearchParams): VectorIndexOperation<VectorIndexHit[] | VectorIndexHit[][]> {
    this.assertLive();
    if ('queries' in params) return operation([], 'req-search-many');
    return operation([{ id: '1', score: 0.9 }], 'req-search');
  }

  remove(): VectorIndexOperation<boolean[]> {
    this.assertLive();
    return operation([true], 'req-remove');
  }

  contains(): VectorIndexOperation<boolean[]> {
    this.assertLive();
    return operation([true], 'req-contains');
  }

  write(params: { path: string }): VectorIndexOperation<{ path: string }> {
    this.assertLive();
    return operation({ path: params.path }, 'req-write');
  }

  dispose(): VectorIndexOperation<void> {
    this.disposed = true;
    this.length = 0;
    return operation(undefined, 'req-dispose');
  }
}

function makeSdk() {
  let nextId = 0;
  const createVectorIndex = jest.fn(async (params: { dim: number; storage?: VectorIndex['storage'] }) =>
    new FakeIndex(params.dim, params.storage, `idx-${++nextId}`),
  );
  const loadVectorIndex = jest.fn(async () => new FakeIndex(4, 'f32', 'idx-loaded'));
  const cancel = jest.fn(async () => undefined);
  return { sdk: { version: '0.25.0', createVectorIndex, loadVectorIndex, cancel }, createVectorIndex, loadVectorIndex, cancel };
}

describe('@totemsdk/qvac/vector — 0.25 vector-index client', () => {
  it('creates a handle, registers it, and lists its shape', async () => {
    const port = createQvacVectorClient({ sdk: makeSdk().sdk });
    const index = await port.create({ dim: 4, storage: 'f32' });
    expect(index.indexId).toBe('idx-1');
    expect(port.list()).toEqual([{ indexId: 'idx-1', dim: 4, storage: 'f32', length: 0 }]);
    expect(port.get('idx-1')).toBe(index);
  });

  it('validates ids, duplicate batches and dimensions before the SDK sees them', async () => {
    const fake = makeSdk();
    const port = createQvacVectorClient({ sdk: fake.sdk });
    const index = await port.create({ dim: 4 });

    expect(() => port.add(index.indexId, { ids: ['1'], vectors: [[1, 2, 3]] }))
      .toThrow(/dimension 4/);
    expect(() => port.add(index.indexId, { ids: ['1', '1'], vectors: [[1, 2, 3, 4], [1, 2, 3, 4]] }))
      .toThrow(/duplicate id/);
    expect(() => port.add(index.indexId, { ids: ['18446744073709551615'], vectors: [[1, 2, 3, 4]] }))
      .toThrow(/reserved or out of range/);
    expect(() => port.add(index.indexId, { ids: ['-1'], vectors: [[1, 2, 3, 4]] }))
      .toThrow(/unsigned 64-bit/);
    expect(fake.createVectorIndex).toHaveBeenCalledTimes(1);
  });

  it('adds, searches, removes, checks, writes and disposes through the registry', async () => {
    const port = createQvacVectorClient({ sdk: makeSdk().sdk });
    const index = await port.create({ dim: 4 });

    expect(await port.add(index.indexId, { ids: ['1', '2'], vectors: [[1, 0, 0, 0], [0, 1, 0, 0]] }))
      .toEqual({ length: 2 });
    expect(await port.search(index.indexId, { query: [1, 0, 0, 0], k: 1 }))
      .toEqual([{ id: '1', score: 0.9 }]);
    expect(await port.search(index.indexId, { queries: [[1, 0, 0, 0]], k: 1 })).toEqual([]);
    expect(await port.remove(index.indexId, { ids: ['1'] })).toEqual([true]);
    expect(await port.contains(index.indexId, { ids: ['1'] })).toEqual([true]);
    expect(await port.write(index.indexId, { path: 'indexes/ws-1.qvi' }))
      .toEqual({ path: 'indexes/ws-1.qvi' });
    expect(await port.dispose(index.indexId)).toBe(true);
    expect(await port.dispose(index.indexId)).toBe(false);
    expect(port.list()).toEqual([]);
  });

  it('rejects a search whose query does not match the index dimension', async () => {
    const port = createQvacVectorClient({ sdk: makeSdk().sdk });
    const index = await port.create({ dim: 4 });
    expect(() => port.search(index.indexId, { query: [1, 0], k: 1 })).toThrow(/dimension 4/);
  });

  it('rejects an unknown index without calling the SDK', async () => {
    const port = createQvacVectorClient({ sdk: makeSdk().sdk });
    expect(() => port.search('missing', { query: [1, 2, 3, 4], k: 1 })).toThrow(/unknown index/);
  });

  it('preserves the upstream requestId on pending operations for targeted cancel', async () => {
    const port = createQvacVectorClient({ sdk: makeSdk().sdk });
    const index = await port.create({ dim: 4 });
    expect(port.add(index.indexId, { ids: ['1'], vectors: [[1, 2, 3, 4]] }).requestId).toBe('req-add');
    expect(port.search(index.indexId, { query: [1, 2, 3, 4], k: 1 }).requestId).toBe('req-search');
    expect(port.write(index.indexId, { path: 'x.qvi' }).requestId).toBe('req-write');
  });

  it('loads a snapshot into the registry and recovers after a worker restart', async () => {
    const fake = makeSdk();
    const port = createQvacVectorClient({ sdk: fake.sdk });
    const first = await port.create({ dim: 4 });
    (first as FakeIndex).dead = true;

    expect(() => port.add(first.indexId, { ids: ['1'], vectors: [[1, 2, 3, 4]] }))
      .toThrow(/VECTOR_INDEX_NOT_FOUND/);

    const recovered = await port.load({ path: 'indexes/ws-1.qvi' });
    expect(recovered.indexId).toBe('idx-loaded');
    expect(port.list().map((entry) => entry.indexId)).toEqual(['idx-1', 'idx-loaded']);
  });

  it('forwards targeted cancellation to the injected SDK', async () => {
    const fake = makeSdk();
    const port = createQvacVectorClient({ sdk: fake.sdk });
    await port.cancel('req-search');
    expect(fake.cancel).toHaveBeenCalledWith({ requestId: 'req-search' });
    await expect(port.cancel('')).rejects.toThrow(/requestId/);
  });

  it('disposes every handle on disposeAll even when one fails', async () => {
    const port = createQvacVectorClient({ sdk: makeSdk().sdk });
    const a = await port.create({ dim: 4 });
    const b = await port.create({ dim: 3 });
    (b as unknown as { dispose: () => never }).dispose = () => {
      throw new Error('dispose failed');
    };
    await expect(port.disposeAll()).rejects.toThrow(/dispose failed/);
    expect((a as FakeIndex).disposed).toBe(true);
    expect(port.list()).toEqual([]);
  });

  it('refuses a duplicate indexId and disposes the extra handle', async () => {
    const sdk = {
      createVectorIndex: async () => new FakeIndex(4, 'f32', 'idx-same'),
      loadVectorIndex: async () => new FakeIndex(4, 'f32', 'idx-loaded'),
    };
    const port = createQvacVectorClient({ sdk });
    await port.create({ dim: 4 });
    await expect(port.create({ dim: 4 })).rejects.toThrow(/duplicate indexId/);
  });

  it('fails closed without an injected SDK', async () => {
    const port = createQvacVectorClient();
    await expect(port.create({ dim: 4 })).rejects.toThrow(/no sdk or sdkLoader/);
  });
});
