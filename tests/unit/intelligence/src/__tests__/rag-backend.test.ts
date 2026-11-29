/**
 * RFC-088 V2 — provider-neutral retrieval backend.
 *
 * Proves the Totem-owned layer over the surviving 0.25 primitives:
 * deterministic chunking, workspace isolation, document hydration, deletion,
 * reindex + snapshot recovery, and the close/delete lifecycle. The vector
 * index is a fake here; the real 0.25 adapter is V3 wiring.
 */

import { createHash } from 'node:crypto';
import {
  TOTEM_CHUNKING_V1,
  chunkText,
  createMemoryRagDocumentStore,
  createRagIndexBackend,
  type RagEmbeddingPort,
  type RagIndexBackend,
  type RagVectorHit,
  type RagVectorIndex,
  type RagVectorPort,
} from '../rag/index.js';

const digest = (domain: string, body: string) =>
  createHash('sha3-256').update(`${domain}\u0000${body}`).digest('hex');

function embed(text: string, dim = 4): readonly number[] {
  const values = Array.from({ length: dim }, () => 0);
  for (const char of text) values[char.codePointAt(0)! % dim] += 1;
  const norm = Math.hypot(...values);
  return norm === 0 ? values : values.map((value) => value / norm);
}

function dot(a: readonly number[], b: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) sum += a[i] * b[i];
  return sum;
}

function makeEmbeddings(overrides: Partial<RagEmbeddingPort> = {}): RagEmbeddingPort {
  return {
    async embed({ text }) {
      return embed(text);
    },
    async embedBatch({ texts }) {
      return texts.map((text) => embed(text));
    },
    ...overrides,
  };
}

interface Snapshot {
  dim: number;
  vectors: Map<string, readonly number[]>;
}

class FakeIndex implements RagVectorIndex {
  readonly indexId: string;
  readonly dim: number;
  readonly vectors = new Map<string, readonly number[]>();
  readonly writes: string[] = [];
  disposed = false;

  constructor(indexId: string, dim: number, snapshots: Map<string, Snapshot>) {
    this.indexId = indexId;
    this.dim = dim;
    this.snapshots = snapshots;
  }

  private readonly snapshots: Map<string, Snapshot>;

  async add(input: { ids: readonly string[]; vectors: readonly (readonly number[])[] }) {
    input.ids.forEach((id, index) => this.vectors.set(id, input.vectors[index]));
    return { length: this.vectors.size };
  }

  async search(input: { query: readonly number[]; k: number }): Promise<readonly RagVectorHit[]> {
    return [...this.vectors.entries()]
      .map(([id, vector]) => ({ id, score: dot(input.query, vector) }))
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      .slice(0, input.k);
  }

  async remove(input: { ids: readonly string[] }) {
    return input.ids.map((id) => this.vectors.delete(id));
  }

  async write(input: { path: string }) {
    this.writes.push(input.path);
    this.snapshots.set(input.path, { dim: this.dim, vectors: new Map(this.vectors) });
    return { path: input.path };
  }

  async dispose() {
    this.disposed = true;
    this.vectors.clear();
  }
}

function makeVectors() {
  const registry = new Map<string, FakeIndex>();
  const snapshots = new Map<string, Snapshot>();
  let next = 0;
  const port: RagVectorPort = {
    async create({ dim }) {
      const index = new FakeIndex(`idx-${++next}`, dim, snapshots);
      registry.set(index.indexId, index);
      return index;
    },
    async load({ path }) {
      const snapshot = snapshots.get(path);
      if (!snapshot) throw new Error(`missing snapshot ${path}`);
      const index = new FakeIndex(`idx-${++next}`, snapshot.dim, snapshots);
      for (const [id, vector] of snapshot.vectors) index.vectors.set(id, vector);
      registry.set(index.indexId, index);
      return index;
    },
    get(indexId) {
      return registry.get(indexId);
    },
    async dispose(indexId) {
      const index = registry.get(indexId);
      if (!index) return false;
      await index.dispose();
      registry.delete(indexId);
      return true;
    },
  };
  return { port, registry, snapshots };
}

function makeBackend(
  overrides: {
    embeddings?: RagEmbeddingPort;
    vectors?: ReturnType<typeof makeVectors>;
    snapshotDir?: string;
  } = {},
): { backend: RagIndexBackend; vectors: ReturnType<typeof makeVectors>; store: ReturnType<typeof createMemoryRagDocumentStore> } {
  const vectors = overrides.vectors ?? makeVectors();
  const store = createMemoryRagDocumentStore();
  const backend = createRagIndexBackend({
    embeddings: overrides.embeddings ?? makeEmbeddings(),
    vectors: vectors.port,
    store,
    digest,
    ...(overrides.snapshotDir !== undefined ? { snapshotDir: overrides.snapshotDir } : {}),
    now: () => 1_000,
  });
  return { backend, vectors, store };
}

describe('RFC-088 chunking (totem:chunking:v1)', () => {
  it('is deterministic and splits on sentence/paragraph boundaries', () => {
    const text =
      'First sentence. Second sentence! Third question?\n\nA new paragraph has more text.';
    const policy = { ...TOTEM_CHUNKING_V1, chunkSize: 48, overlap: 8 };
    const first = chunkText(text, policy);
    expect(chunkText(text, policy)).toEqual(first);
    expect(first.length).toBeGreaterThan(1);
    expect(first.join(' ')).toContain('Third question?');
    expect(first.join(' ')).toContain('new paragraph');
  });

  it('rejects an overlap that is not smaller than the chunk size', () => {
    expect(() => chunkText('x', { ...TOTEM_CHUNKING_V1, chunkSize: 10, overlap: 10 }))
      .toThrow(/overlap must be smaller/);
  });
});

describe('RFC-088 V2 — retrieval backend', () => {
  it('ingests chunks, searches the workspace, and hydrates documents', async () => {
    const { backend } = makeBackend();
    const ingested = await backend.ingest({
      workspaceId: 'ws-1',
      embeddingModelId: 'model-a',
      documents: [
        { content: 'Saturn moon Titan has methane lakes.', sourceRef: 'doc-1' },
        { content: 'Solar panels turn sunlight into electricity.', sourceRef: 'doc-2' },
      ],
    });
    expect(ingested.ingested).toBe(2);
    expect(ingested.ids).toHaveLength(2);

    const hits = await backend.search({
      workspaceId: 'ws-1',
      embeddingModelId: 'model-a',
      query: 'Titan methane lakes',
      k: 2,
    });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0].doc.workspaceId).toBe('ws-1');
    expect(hits[0].doc.sourceRef).toBe('doc-1');
    expect(hits[0].doc.chunkIndex).toBe(0);
    for (const hit of hits) expect(hit.doc.workspaceId).toBe('ws-1');
  });

  it('never returns another workspace’s documents', async () => {
    const { backend } = makeBackend();
    await backend.ingest({
      workspaceId: 'ws-1',
      embeddingModelId: 'model-a',
      documents: [{ content: 'identical content', sourceRef: 'one' }],
    });
    await backend.ingest({
      workspaceId: 'ws-2',
      embeddingModelId: 'model-a',
      documents: [{ content: 'identical content', sourceRef: 'two' }],
    });

    const one = await backend.search({ workspaceId: 'ws-1', embeddingModelId: 'model-a', query: 'identical content', k: 10 });
    const two = await backend.search({ workspaceId: 'ws-2', embeddingModelId: 'model-a', query: 'identical content', k: 10 });
    expect(one.every((hit) => hit.doc.workspaceId === 'ws-1')).toBe(true);
    expect(two.every((hit) => hit.doc.workspaceId === 'ws-2')).toBe(true);
    expect(one[0].doc.sourceRef).toBe('one');
    expect(two[0].doc.sourceRef).toBe('two');
  });

  it('binds a workspace to one embedding model', async () => {
    const { backend } = makeBackend();
    await backend.ingest({
      workspaceId: 'ws-1',
      embeddingModelId: 'model-a',
      documents: [{ content: 'text' }],
    });
    await expect(
      backend.search({ workspaceId: 'ws-1', embeddingModelId: 'model-b', query: 'text' }),
    ).rejects.toThrow(/bound to embedding model 'model-a'/);
  });

  it('rejects an embedding dimension change without a reindex', async () => {
    const { backend, store } = makeBackend();
    await store.putWorkspace({
      workspaceId: 'ws-1',
      embeddingModelId: 'model-a',
      dimension: 3,
      open: true,
    });
    await expect(
      backend.ingest({
        workspaceId: 'ws-1',
        embeddingModelId: 'model-a',
        documents: [{ content: 'text' }],
      }),
    ).rejects.toThrow(/dimension 4 does not match workspace dimension 3/);
  });

  it('deletes documents and their vector refs', async () => {
    const { backend } = makeBackend();
    const ingested = await backend.ingest({
      workspaceId: 'ws-1',
      embeddingModelId: 'model-a',
      documents: [
        { content: 'alpha document' },
        { content: 'beta document' },
      ],
    });
    const removed = await backend.delete({ workspaceId: 'ws-1', ids: [ingested.ids[0]] });
    expect(removed).toBe(1);

    const hits = await backend.search({
      workspaceId: 'ws-1',
      embeddingModelId: 'model-a',
      query: 'beta document',
      k: 10,
    });
    expect(hits.map((hit) => hit.doc.id)).not.toContain(ingested.ids[0]);
    expect(hits.map((hit) => hit.doc.id)).toContain(ingested.ids[1]);
  });

  it('reindexes into a fresh index, snapshots it and disposes the old handle', async () => {
    const { backend, vectors } = makeBackend({ snapshotDir: '/var/lib/totem/rag' });
    await backend.ingest({
      workspaceId: 'ws-1',
      embeddingModelId: 'model-a',
      documents: [{ content: 'alpha document' }],
    });
    const before = [...vectors.registry.values()][0];
    expect(before).toBeDefined();

    const result = await backend.reindex({ workspaceId: 'ws-1', embeddingModelId: 'model-a' });
    expect(result.reindexed).toBe(1);
    expect(before.disposed).toBe(true);

    const after = [...vectors.registry.values()][0];
    expect(after.indexId).not.toBe(before.indexId);
    expect(after.writes).toEqual([`/var/lib/totem/rag/ws-1/gen-1.qvi`]);

    const hits = await backend.search({
      workspaceId: 'ws-1',
      embeddingModelId: 'model-a',
      query: 'alpha document',
      k: 1,
    });
    expect(hits).toHaveLength(1);
  });

  it('recovers a workspace from its snapshot when the worker handle is gone', async () => {
    const { backend, vectors, store } = makeBackend();
    await backend.ingest({
      workspaceId: 'ws-1',
      embeddingModelId: 'model-a',
      documents: [{ content: 'alpha document' }],
    });
    const record = await store.getWorkspace('ws-1');
    expect(record?.indexId).toBeDefined();
    // Simulate a worker restart: the live handle disappears, the snapshot stays.
    const handle = vectors.registry.get(record!.indexId!);
    await handle!.write({ path: '/var/lib/totem/rag/ws-1/gen-1.qvi' });
    await vectors.port.dispose(record!.indexId!);
    await store.putWorkspace({
      ...record!,
      indexId: undefined,
      snapshotRef: { path: '/var/lib/totem/rag/ws-1/gen-1.qvi', generation: 1, createdAt: 1 },
    });

    const hits = await backend.search({
      workspaceId: 'ws-1',
      embeddingModelId: 'model-a',
      query: 'alpha document',
      k: 1,
    });
    expect(hits).toHaveLength(1);
    expect(hits[0].doc.content).toBe('alpha document');
  });

  it('closes a workspace (snapshot + dispose) and deletes on request', async () => {
    const { backend, vectors, store } = makeBackend({ snapshotDir: '/snap' });
    await backend.ingest({
      workspaceId: 'ws-1',
      embeddingModelId: 'model-a',
      documents: [{ content: 'alpha document' }],
    });
    const handle = [...vectors.registry.values()][0];
    await backend.closeWorkspace({ workspaceId: 'ws-1' });
    const record = await store.getWorkspace('ws-1');
    expect(record?.open).toBe(false);
    expect(record?.snapshotRef?.path).toBe('/snap/ws-1/gen-1.qvi');
    expect(handle.disposed).toBe(true);

    await backend.closeWorkspace({ workspaceId: 'ws-1', deleteOnClose: true });
    expect(await store.getWorkspace('ws-1')).toBeUndefined();
    expect(await backend.listWorkspaces()).toEqual([]);
  });

  it('lists workspaces with document counts and supports deletion', async () => {
    const { backend, vectors } = makeBackend();
    await backend.ingest({
      workspaceId: 'ws-1',
      embeddingModelId: 'model-a',
      documents: [{ content: 'a' }, { content: 'b' }],
    });
    const handle = [...vectors.registry.values()][0];
    expect(await backend.listWorkspaces()).toEqual([
      expect.objectContaining({ workspaceId: 'ws-1', documents: 2, open: true }),
    ]);
    await backend.deleteWorkspace({ workspaceId: 'ws-1' });
    expect(await backend.listWorkspaces()).toEqual([]);
    expect(handle.disposed).toBe(true);
  });

  it('returns no hits for an unknown workspace and rejects empty keys', async () => {
    const { backend } = makeBackend();
    expect(await backend.search({ workspaceId: 'missing', embeddingModelId: 'model-a', query: 'x' })).toEqual([]);
    await expect(backend.search({ workspaceId: '', embeddingModelId: 'model-a', query: 'x' }))
      .rejects.toThrow(/workspaceId/);
  });

  it('rejects an embedding count that does not match the chunks', async () => {
    const embeddings = makeEmbeddings({
      async embedBatch() {
        return [];
      },
    });
    const { backend } = makeBackend({ embeddings });
    await expect(
      backend.ingest({
        workspaceId: 'ws-1',
        embeddingModelId: 'model-a',
        documents: [{ content: 'text' }],
      }),
    ).rejects.toThrow(/embedding count 0 does not match chunk count 1/);
  });
});
