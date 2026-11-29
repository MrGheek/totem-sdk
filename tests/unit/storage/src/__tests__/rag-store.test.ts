/**
 * RFC-089 V3 — durable retrieval store on the SDK's SQLite engine.
 *
 * The schema is relational, so vector-id allocation and the document/ref
 * writes can commit together. These tests exercise the `RagDocumentStore`
 * contract and persistence across reopen; the retrieval semantics are covered
 * by the intelligence backend tests.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteRagDocumentStore } from '../rag/index.js';
import type { RagDocument } from '../rag/index.js';

function doc(overrides: Partial<RagDocument> = {}): RagDocument {
  return {
    id: 'doc-1',
    workspaceId: 'ws-1',
    embeddingModelId: 'model-a',
    content: 'alpha document',
    chunkIndex: 0,
    ...overrides,
  };
}

describe('@totemsdk/storage/rag — SQLite RagDocumentStore', () => {
  it('stores, hydrates and lists documents in chunk order', async () => {
    const store = createSqliteRagDocumentStore();
    await store.putDocuments([
      doc({ id: 'b', chunkIndex: 1, content: 'second' }),
      doc({ id: 'a', chunkIndex: 0, content: 'first', metadata: { source: 'test' } }),
    ]);

    expect((await store.getDocuments('ws-1', ['a', 'b', 'missing'])).map((d) => d.id)).toEqual([
      'a',
      'b',
    ]);
    expect((await store.listDocuments('ws-1')).map((d) => d.id)).toEqual(['a', 'b']);
    expect((await store.getDocuments('ws-1', ['a']))[0].metadata).toEqual({ source: 'test' });
    await store.close();
  });

  it('allocates monotonic vector ids and resolves the doc map', async () => {
    const store = createSqliteRagDocumentStore();
    const first = await store.allocateVectorIds('ws-1', 2);
    const second = await store.allocateVectorIds('ws-1', 1);
    expect(first).toEqual(['1', '2']);
    expect(second).toEqual(['3']);

    await store.putVectorRefs('ws-1', [
      { docId: 'doc-1', vectorId: first[0] },
      { docId: 'doc-2', vectorId: first[1] },
    ]);
    expect(await store.getVectorId('ws-1', 'doc-1')).toBe('1');
    expect(await store.resolveVectorIds('ws-1', ['2', '3'])).toEqual(
      new Map([['2', 'doc-2']]),
    );

    await store.deleteVectorRefs('ws-1', ['doc-1']);
    expect(await store.getVectorId('ws-1', 'doc-1')).toBeUndefined();
    await store.close();
  });

  it('upserts workspace records including snapshots', async () => {
    const store = createSqliteRagDocumentStore();
    await store.putWorkspace({
      workspaceId: 'ws-1',
      embeddingModelId: 'model-a',
      dimension: 4,
      indexId: 'idx-1',
      open: true,
    });
    await store.putWorkspace({
      workspaceId: 'ws-1',
      embeddingModelId: 'model-a',
      dimension: 4,
      indexId: 'idx-2',
      open: false,
      snapshotRef: { path: '/snap/ws-1/gen-1.qvi', generation: 1, createdAt: 10, digest: 'abc' },
    });

    expect(await store.getWorkspace('ws-1')).toEqual({
      workspaceId: 'ws-1',
      embeddingModelId: 'model-a',
      dimension: 4,
      indexId: 'idx-2',
      open: false,
      snapshotRef: {
        path: '/snap/ws-1/gen-1.qvi',
        generation: 1,
        createdAt: 10,
        digest: 'abc',
      },
    });
    expect((await store.listWorkspaces()).map((w) => w.workspaceId)).toEqual(['ws-1']);
    await store.close();
  });

  it('deletes documents and the whole workspace', async () => {
    const store = createSqliteRagDocumentStore();
    await store.putDocuments([doc({ id: 'a' }), doc({ id: 'b', chunkIndex: 1 })]);
    await store.allocateVectorIds('ws-1', 2);
    await store.putVectorRefs('ws-1', [{ docId: 'a', vectorId: '1' }]);

    expect(await store.deleteDocuments('ws-1', ['a'])).toBe(1);
    expect((await store.listDocuments('ws-1')).map((d) => d.id)).toEqual(['b']);

    await store.deleteWorkspace('ws-1');
    expect(await store.listDocuments('ws-1')).toEqual([]);
    expect(await store.getVectorId('ws-1', 'a')).toBeUndefined();
    expect(await store.getWorkspace('ws-1')).toBeUndefined();
    expect(await store.allocateVectorIds('ws-1', 1)).toEqual(['1']);
    await store.close();
  });

  it('persists documents and the id counter across reopen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'totem-rag-'));
    const path = join(dir, 'rag.sqlite');
    try {
      const first = createSqliteRagDocumentStore({ path });
      await first.putDocuments([doc()]);
      const [vectorId] = await first.allocateVectorIds('ws-1', 1);
      await first.putVectorRefs('ws-1', [{ docId: 'doc-1', vectorId }]);
      await first.close();

      const second = createSqliteRagDocumentStore({ path });
      expect((await second.getDocuments('ws-1', ['doc-1']))[0].content).toBe('alpha document');
      expect(await second.allocateVectorIds('ws-1', 1)).toEqual(['2']);
      await second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects empty keys and non-positive id counts', async () => {
    const store = createSqliteRagDocumentStore();
    await expect(store.allocateVectorIds('ws-1', 0)).rejects.toThrow(/positive integer/);
    await expect(store.getDocuments('', ['a'])).rejects.toThrow(/workspaceId/);
    await store.close();
  });
});
