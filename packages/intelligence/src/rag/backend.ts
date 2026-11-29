/**
 * RFC-088 V2 — provider-neutral retrieval backend.
 *
 * Documents are Totem records; vectors live in the 0.25 vector index. Every
 * call is scoped to one (workspace, embedding model). The backend never
 * searches another workspace's index, and it only uses the surviving 0.25
 * primitives (embed/embedBatch + vector index), never the removed `rag*` ops.
 */

import { canonicalJson } from '../training/canonical.js';
import { chunkText, TOTEM_CHUNKING_V1, validateChunkingPolicy } from './chunking.js';
import type {
  RagDeleteInput,
  RagDocument,
  RagIndexBackend,
  RagIndexBackendOptions,
  RagIngestInput,
  RagReindexInput,
  RagSearchHit,
  RagSearchInput,
  RagSnapshotRef,
  RagSourceDocument,
  RagVectorIndex,
  RagWorkspaceRecord,
} from './types.js';

const DEFAULT_K = 8;

export function createRagIndexBackend(options: RagIndexBackendOptions): RagIndexBackend {
  const { embeddings, vectors, store, digest } = options;
  const chunking = options.chunking ?? TOTEM_CHUNKING_V1;
  validateChunkingPolicy(chunking);
  const now = options.now ?? Date.now;
  const log = options.onLog ?? (() => {});

  async function recordFor(workspaceId: string, modelId: string): Promise<RagWorkspaceRecord | undefined> {
    assertKey(workspaceId, 'workspaceId');
    assertKey(modelId, 'embeddingModelId');
    const record = await store.getWorkspace(workspaceId);
    if (record && record.embeddingModelId !== modelId) {
      throw new Error(
        `rag: workspace '${workspaceId}' is bound to embedding model '${record.embeddingModelId}', not '${modelId}'`,
      );
    }
    return record;
  }

  async function openIndex(record: RagWorkspaceRecord): Promise<RagVectorIndex | undefined> {
    if (record.indexId) {
      const existing = vectors.get(record.indexId);
      if (existing) return existing;
    }
    if (record.snapshotRef) {
      const loaded = await vectors.load({ path: record.snapshotRef.path });
      await store.putWorkspace({
        ...record,
        indexId: loaded.indexId,
        dimension: loaded.dim,
        open: true,
      });
      log('info', 'rag: recovered workspace from snapshot', {
        workspaceId: record.workspaceId,
        path: record.snapshotRef.path,
      });
      return loaded;
    }
    return undefined;
  }

  async function writeSnapshot(
    record: RagWorkspaceRecord,
    index: RagVectorIndex,
  ): Promise<RagSnapshotRef | undefined> {
    if (!options.snapshotDir) return record.snapshotRef;
    const generation = (record.snapshotRef?.generation ?? 0) + 1;
    const base = options.snapshotDir.replace(/\/+$/, '');
    const path = `${base}/${encodeURIComponent(record.workspaceId)}/gen-${generation}.qvi`;
    const written = await index.write({ path });
    return { path: written.path, generation, createdAt: now() };
  }

  async function deleteWorkspace(workspaceId: string): Promise<void> {
    assertKey(workspaceId, 'workspaceId');
    const record = await store.getWorkspace(workspaceId);
    if (record?.indexId) await vectors.dispose(record.indexId);
    await store.deleteWorkspace(workspaceId);
  }

  return {
    async ingest(input: RagIngestInput) {
      assertKey(input.workspaceId, 'workspaceId');
      assertKey(input.embeddingModelId, 'embeddingModelId');
      if (!Array.isArray(input.documents)) throw new Error('rag: documents must be an array');

      const chunks: Array<{ source: RagSourceDocument; index: number; content: string }> = [];
      for (const source of input.documents) {
        if (!source || typeof source.content !== 'string') {
          throw new Error('rag: each source document requires string content');
        }
        const pieces = chunkText(source.content, input.chunking ?? chunking);
        pieces.forEach((content, index) => chunks.push({ source, index, content }));
      }
      if (chunks.length === 0) return { ingested: 0, ids: [] };

      const vectorsOut = await embeddings.embedBatch({
        modelId: input.embeddingModelId,
        texts: chunks.map((chunk) => chunk.content),
      });
      if (vectorsOut.length !== chunks.length) {
        throw new Error(`rag: embedding count ${vectorsOut.length} does not match chunk count ${chunks.length}`);
      }
      const dim = vectorsOut[0]?.length ?? 0;
      if (dim <= 0) throw new Error('rag: embeddings must be non-empty');
      for (const row of vectorsOut) {
        if (row.length !== dim) throw new Error('rag: embeddings have inconsistent dimensions');
      }

      const record = await recordFor(input.workspaceId, input.embeddingModelId);
      if (record && record.dimension !== dim) {
        throw new Error(
          `rag: embedding dimension ${dim} does not match workspace dimension ${record.dimension}; reindex required`,
        );
      }

      let index = record ? await openIndex(record) : undefined;
      if (!index) index = await vectors.create({ dim });

      const docs: RagDocument[] = chunks.map((chunk) => {
        const id = digest(
          'TOTEM_RAG_DOCUMENT_V1',
          canonicalJson({
            workspaceId: input.workspaceId,
            embeddingModelId: input.embeddingModelId,
            sourceRef: chunk.source.sourceRef ?? null,
            chunkIndex: chunk.index,
            content: chunk.content,
          }),
        );
        return {
          id,
          workspaceId: input.workspaceId,
          embeddingModelId: input.embeddingModelId,
          content: chunk.content,
          ...(chunk.source.metadata !== undefined ? { metadata: chunk.source.metadata } : {}),
          ...(chunk.source.sourceRef !== undefined
            ? {
                sourceRef: chunk.source.sourceRef,
                chunkOf: digest(
                  'TOTEM_RAG_SOURCE_V1',
                  canonicalJson({
                    workspaceId: input.workspaceId,
                    sourceRef: chunk.source.sourceRef,
                  }),
                ),
              }
            : {}),
          chunkIndex: chunk.index,
        };
      });

      const vectorIds = await store.allocateVectorIds(input.workspaceId, docs.length);
      await index.add({ ids: vectorIds, vectors: vectorsOut });
      await store.putDocuments(docs);
      await store.putVectorRefs(
        input.workspaceId,
        docs.map((doc, i) => ({ docId: doc.id, vectorId: vectorIds[i] })),
      );
      await store.putWorkspace({
        workspaceId: input.workspaceId,
        embeddingModelId: input.embeddingModelId,
        dimension: dim,
        indexId: index.indexId,
        open: true,
        ...(record?.snapshotRef !== undefined ? { snapshotRef: record.snapshotRef } : {}),
      });

      log('debug', 'rag: ingested', {
        workspaceId: input.workspaceId,
        documents: docs.length,
        indexId: index.indexId,
      });
      return { ingested: docs.length, ids: docs.map((doc) => doc.id) };
    },

    async search(input: RagSearchInput): Promise<readonly RagSearchHit[]> {
      const record = await recordFor(input.workspaceId, input.embeddingModelId);
      if (!record) return [];
      const index = await openIndex(record);
      if (!index) return [];

      const k = input.k ?? DEFAULT_K;
      if (!Number.isInteger(k) || k <= 0) throw new Error('rag: k must be a positive integer');
      const query = await embeddings.embed({ modelId: input.embeddingModelId, text: input.query });
      if (query.length !== record.dimension) {
        throw new Error(
          `rag: query dimension ${query.length} does not match workspace dimension ${record.dimension}`,
        );
      }

      const hits = await index.search({ query, k });
      if (hits.length === 0) return [];
      const mapping = await store.resolveVectorIds(
        input.workspaceId,
        hits.map((hit) => hit.id),
      );
      const docIds = hits
        .map((hit) => mapping.get(hit.id))
        .filter((id): id is string => typeof id === 'string');
      const docs = await store.getDocuments(input.workspaceId, docIds);
      const byId = new Map(docs.map((doc) => [doc.id, doc]));
      return hits.flatMap((hit) => {
        const docId = mapping.get(hit.id);
        const doc = docId ? byId.get(docId) : undefined;
        return doc ? [{ doc, score: hit.score }] : [];
      });
    },

    async delete(input: RagDeleteInput): Promise<number> {
      assertKey(input.workspaceId, 'workspaceId');
      if (!Array.isArray(input.ids) || input.ids.length === 0) return 0;
      const record = await store.getWorkspace(input.workspaceId);
      if (!record) return 0;
      const index = await openIndex(record);
      const vectorIds: string[] = [];
      for (const id of input.ids) {
        const vectorId = await store.getVectorId(input.workspaceId, id);
        if (vectorId) vectorIds.push(vectorId);
      }
      if (index && vectorIds.length > 0) await index.remove({ ids: vectorIds });
      const removed = await store.deleteDocuments(input.workspaceId, input.ids);
      await store.deleteVectorRefs(input.workspaceId, input.ids);
      return removed;
    },

    async reindex(input: RagReindexInput) {
      const record = await recordFor(input.workspaceId, input.embeddingModelId);
      const docs = await store.listDocuments(input.workspaceId);
      if (docs.length === 0) return { reindexed: 0 };

      const vectorsOut = await embeddings.embedBatch({
        modelId: input.embeddingModelId,
        texts: docs.map((doc) => doc.content),
      });
      if (vectorsOut.length !== docs.length) {
        throw new Error('rag: embedding count does not match document count');
      }
      const dim = vectorsOut[0]?.length ?? 0;
      if (dim <= 0) throw new Error('rag: embeddings must be non-empty');

      const index = await vectors.create({ dim });
      const vectorIds = await store.allocateVectorIds(input.workspaceId, docs.length);
      await index.add({ ids: vectorIds, vectors: vectorsOut });
      await store.putVectorRefs(
        input.workspaceId,
        docs.map((doc, i) => ({ docId: doc.id, vectorId: vectorIds[i] })),
      );

      const snapshotRecord: RagWorkspaceRecord = record ?? {
        workspaceId: input.workspaceId,
        embeddingModelId: input.embeddingModelId,
        dimension: dim,
        open: true,
      };
      const snapshotRef = await writeSnapshot(snapshotRecord, index);
      if (record?.indexId) await vectors.dispose(record.indexId);

      await store.putWorkspace({
        workspaceId: input.workspaceId,
        embeddingModelId: input.embeddingModelId,
        dimension: dim,
        indexId: index.indexId,
        open: true,
        ...(snapshotRef !== undefined ? { snapshotRef } : {}),
      });
      log('info', 'rag: reindexed', { workspaceId: input.workspaceId, documents: docs.length });
      return { reindexed: docs.length };
    },

    async listWorkspaces() {
      const records = await store.listWorkspaces();
      const out = [];
      for (const record of records) {
        const docs = await store.listDocuments(record.workspaceId);
        out.push({ ...record, documents: docs.length });
      }
      return out;
    },

    async closeWorkspace(input) {
      assertKey(input.workspaceId, 'workspaceId');
      const record = await store.getWorkspace(input.workspaceId);
      if (!record) return;
      if (input.deleteOnClose === true) {
        await deleteWorkspace(input.workspaceId);
        return;
      }
      const index = record.indexId ? vectors.get(record.indexId) : undefined;
      const snapshotRef = index ? await writeSnapshot(record, index) : record.snapshotRef;
      if (record.indexId) await vectors.dispose(record.indexId);
      await store.putWorkspace({
        ...record,
        open: false,
        ...(snapshotRef !== undefined ? { snapshotRef } : {}),
      });
    },

    async deleteWorkspace(input) {
      await deleteWorkspace(input.workspaceId);
    },
  };
}

function assertKey(value: string, label: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`rag: ${label} must be a non-empty string`);
  }
}
