/**
 * RFC-089 V3 — QVAC 0.25 ports for the Totem retrieval backend.
 *
 * Proves the wiring: embed/embedBatch → RagEmbeddingPort and the host-only
 * vector client → RagVectorPort, then a real ingest/search through
 * `createRagIndexBackend`. No `rag*` function is used anywhere.
 */

import { createHash } from 'node:crypto';
import {
  createMemoryRagDocumentStore,
  createRagIndexBackend,
} from '@totemsdk/intelligence/rag';
import {
  createQvacRagEmbeddingPort,
  createQvacRagVectorPort,
  type QvacEmbeddingSdkLike,
} from '../retrieval.js';
import type { QvacVectorClient, VectorIndex } from '../vector.js';

const digest = (domain: string, body: string) =>
  createHash('sha3-256').update(`${domain}\u0000${body}`).digest('hex');

function fakeEmbeddings() {
  const embed = (text: string): readonly number[] => {
    const values = [0, 0, 0, 0];
    for (const char of text) values[char.codePointAt(0)! % 4] += 1;
    const norm = Math.hypot(...values) || 1;
    return values.map((value) => value / norm);
  };
  const sdk: QvacEmbeddingSdkLike = {
    async embed({ text }) {
      return { embedding: embed(text) };
    },
    async embedBatch({ inputs }) {
      return { embedding: inputs.map(embed) };
    },
  };
  return { sdk, embed };
}

class FakeHandle implements VectorIndex {
  readonly indexId: string;
  readonly dim: number;
  storage = 'turbovec-q4' as const;
  readonly vectors = new Map<string, readonly number[]>();
  writes: string[] = [];
  disposed = false;

  constructor(indexId: string, dim: number) {
    this.indexId = indexId;
    this.dim = dim;
  }

  get length() {
    return this.vectors.size;
  }

  async add(input: { ids: readonly string[]; vectors: readonly (readonly number[])[] }) {
    input.ids.forEach((id, index) => this.vectors.set(id, input.vectors[index]));
    return { length: this.vectors.size };
  }

  async search(input: { query: readonly number[]; k: number }) {
    return [...this.vectors.entries()]
      .map(([id, vector]) => ({
        id,
        score: vector.reduce((sum, value, index) => sum + value * (input.query[index] ?? 0), 0),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, input.k);
  }

  async remove(input: { ids: readonly string[] }) {
    return input.ids.map((id) => this.vectors.delete(id));
  }

  async contains(input: { ids: readonly string[] }) {
    return input.ids.map((id) => this.vectors.has(id));
  }

  async write(input: { path: string }) {
    this.writes.push(input.path);
    return { path: input.path };
  }

  async dispose() {
    this.disposed = true;
  }
}

function fakeVectorClient() {
  const handles = new Map<string, FakeHandle>();
  let next = 0;
  const client = {
    providerId: 'qvac',
    async create({ dim }: { dim: number }) {
      const handle = new FakeHandle(`idx-${++next}`, dim);
      handles.set(handle.indexId, handle);
      return handle;
    },
    async load({ path }: { path: string }) {
      const handle = new FakeHandle(`idx-${++next}`, 4);
      handle.writes.push(path);
      handles.set(handle.indexId, handle);
      return handle;
    },
    get(indexId: string) {
      return handles.get(indexId);
    },
    async dispose(indexId: string) {
      const handle = handles.get(indexId);
      if (!handle) return false;
      await handle.dispose();
      handles.delete(indexId);
      return true;
    },
  } as unknown as QvacVectorClient;
  return { client, handles };
}

describe('@totemsdk/qvac/retrieval — 0.25 ports', () => {
  it('maps embed and embedBatch onto RagEmbeddingPort', async () => {
    const { sdk, embed } = fakeEmbeddings();
    const port = createQvacRagEmbeddingPort({ sdk });
    expect(await port.embed({ modelId: 'm', text: 'hello' })).toEqual(embed('hello'));
    expect(await port.embedBatch({ modelId: 'm', texts: ['a', 'b'] })).toEqual([
      embed('a'),
      embed('b'),
    ]);
  });

  it('falls back to sequential embed when embedBatch is absent', async () => {
    const { sdk, embed } = fakeEmbeddings();
    const withoutBatch = { embed: sdk.embed };
    const port = createQvacRagEmbeddingPort({ sdk: withoutBatch });
    expect(await port.embedBatch({ modelId: 'm', texts: ['a', 'b'] })).toEqual([
      embed('a'),
      embed('b'),
    ]);
  });

  it('rejects a mismatched embedBatch response', async () => {
    const port = createQvacRagEmbeddingPort({
      sdk: {
        async embed({ text }) {
          return { embedding: [text.length] };
        },
        async embedBatch() {
          return { embedding: [] };
        },
      },
    });
    await expect(port.embedBatch({ modelId: 'm', texts: ['a'] })).rejects.toThrow(/mismatched/);
  });

  it('maps the vector client onto RagVectorPort', async () => {
    const { client, handles } = fakeVectorClient();
    const port = createQvacRagVectorPort(client);
    const index = await port.create({ dim: 4, storage: 'turbovec-q4' });
    expect(index.indexId).toBe('idx-1');
    expect(index.dim).toBe(4);
    await index.add({ ids: ['1'], vectors: [[0.5, 0.5, 0, 0]] });
    expect(await index.search({ query: [1, 0, 0, 0], k: 1 })).toEqual([
      { id: '1', score: 0.5 },
    ]);
    expect(port.get(index.indexId)?.indexId).toBe(index.indexId);
    expect(await port.dispose(index.indexId)).toBe(true);
    expect(handles.size).toBe(0);
  });

  it('drives a real ingest/search through the Totem backend without any rag* call', async () => {
    const { sdk } = fakeEmbeddings();
    const { client } = fakeVectorClient();
    const backend = createRagIndexBackend({
      embeddings: createQvacRagEmbeddingPort({ sdk }),
      vectors: createQvacRagVectorPort(client),
      store: createMemoryRagDocumentStore(),
      digest,
    });

    const ingested = await backend.ingest({
      workspaceId: 'ws-1',
      embeddingModelId: 'model-a',
      documents: [{ content: 'Titan has methane lakes.', sourceRef: 'doc-1' }],
    });
    expect(ingested.ingested).toBe(1);

    const hits = await backend.search({
      workspaceId: 'ws-1',
      embeddingModelId: 'model-a',
      query: 'methane lakes on Titan',
      k: 1,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0].doc.workspaceId).toBe('ws-1');
    expect(hits[0].doc.sourceRef).toBe('doc-1');
  });
});
