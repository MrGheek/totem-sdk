/**
 * @module @totemsdk/storage/rag
 *
 * RFC-089 V3 — durable `RagDocumentStore` on the SDK's SQLite engine.
 *
 * The retrieval backend in `@totemsdk/intelligence/rag` owns the contract; this
 * adapter owns the relational schema. It uses `SqliteStore.transactionalSync`
 * so a document write + vector-id allocation + ref write can commit together,
 * and `better-sqlite3` stays behind `@totemsdk/storage/sqlite` (this subpath).
 *
 * This is not a vector store: vectors live in the QVAC 0.25 index. The tables
 * here hold documents, workspace records, the id→vectorId map and the id
 * counter.
 */

import type {
  RagDocument,
  RagDocumentStore,
  RagSnapshotRef,
  RagWorkspaceRecord,
} from '@totemsdk/intelligence/rag';
import { SqliteStore } from '../adapters/sqlite-store.js';

export type {
  RagDocument,
  RagDocumentStore,
  RagSnapshotRef,
  RagWorkspaceRecord,
} from '@totemsdk/intelligence/rag';

export interface SqliteRagDocumentStoreOptions {
  /** SQLite path; defaults to `:memory:` (tests). */
  readonly path?: string;
  /** Reuse an existing `SqliteStore` instead of opening a new one. */
  readonly store?: SqliteStore;
}

export interface SqliteRagDocumentStore extends RagDocumentStore {
  close(): Promise<void>;
}

interface WorkspaceRow {
  workspace_id: string;
  embedding_model_id: string;
  dimension: number;
  index_id: string | null;
  open: number;
  snapshot_path: string | null;
  snapshot_digest: string | null;
  snapshot_generation: number | null;
  snapshot_created_at: number | null;
}

interface DocumentRow {
  workspace_id: string;
  doc_id: string;
  embedding_model_id: string;
  content: string;
  metadata_json: string | null;
  source_ref: string | null;
  chunk_index: number;
  chunk_of: string | null;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS rag_workspace (
    workspace_id       TEXT PRIMARY KEY,
    embedding_model_id TEXT NOT NULL,
    dimension          INTEGER NOT NULL,
    index_id           TEXT,
    open               INTEGER NOT NULL DEFAULT 1,
    snapshot_path      TEXT,
    snapshot_digest    TEXT,
    snapshot_generation INTEGER,
    snapshot_created_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS rag_document (
    workspace_id       TEXT NOT NULL,
    doc_id             TEXT NOT NULL,
    embedding_model_id TEXT NOT NULL,
    content            TEXT NOT NULL,
    metadata_json      TEXT,
    source_ref         TEXT,
    chunk_index        INTEGER NOT NULL,
    chunk_of           TEXT,
    PRIMARY KEY (workspace_id, doc_id)
  );
  CREATE INDEX IF NOT EXISTS rag_document_workspace
    ON rag_document (workspace_id, chunk_index, doc_id);
  CREATE TABLE IF NOT EXISTS rag_vector_ref (
    workspace_id TEXT NOT NULL,
    doc_id       TEXT NOT NULL,
    vector_id    TEXT NOT NULL,
    PRIMARY KEY (workspace_id, doc_id),
    UNIQUE (workspace_id, vector_id)
  );
  CREATE TABLE IF NOT EXISTS rag_counter (
    workspace_id TEXT PRIMARY KEY,
    next_id      TEXT NOT NULL
  );
`;

export function createSqliteRagDocumentStore(
  options: SqliteRagDocumentStoreOptions = {},
): SqliteRagDocumentStore {
  const owned = options.store === undefined;
  const store = options.store ?? new SqliteStore(options.path ?? ':memory:', {
    // The KV table is not used by this schema; skip creating it.
    createKvTable: false,
  });
  store.transactionalSync((tx) => tx.exec(SCHEMA));

  const api: SqliteRagDocumentStore = {
    async putDocuments(docs) {
      if (docs.length === 0) return;
      store.transactionalSync((tx) => {
        for (const doc of docs) {
          assertKey(doc.workspaceId, 'workspaceId');
          assertKey(doc.id, 'document id');
          tx.run(
            `INSERT INTO rag_document
              (workspace_id, doc_id, embedding_model_id, content, metadata_json, source_ref, chunk_index, chunk_of)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(workspace_id, doc_id) DO UPDATE SET
               embedding_model_id = excluded.embedding_model_id,
               content = excluded.content,
               metadata_json = excluded.metadata_json,
               source_ref = excluded.source_ref,
               chunk_index = excluded.chunk_index,
               chunk_of = excluded.chunk_of`,
            doc.workspaceId,
            doc.id,
            doc.embeddingModelId,
            doc.content,
            doc.metadata === undefined ? null : JSON.stringify(doc.metadata),
            doc.sourceRef ?? null,
            doc.chunkIndex,
            doc.chunkOf ?? null,
          );
        }
      });
    },

    async getDocuments(workspaceId, ids) {
      assertKey(workspaceId, 'workspaceId');
      if (ids.length === 0) return [];
      const placeholders = ids.map(() => '?').join(', ');
      const rows = store.transactionalSync((tx) =>
        tx.all<DocumentRow>(
          `SELECT * FROM rag_document
            WHERE workspace_id = ? AND doc_id IN (${placeholders})`,
          workspaceId,
          ...ids,
        ),
      );
      const byId = new Map(rows.map((row) => [row.doc_id, toDocument(row)]));
      const out: RagDocument[] = [];
      for (const id of ids) {
        const doc = byId.get(id);
        if (doc) out.push(doc);
      }
      return out;
    },

    async listDocuments(workspaceId) {
      assertKey(workspaceId, 'workspaceId');
      return store.transactionalSync((tx) =>
        tx
          .all<DocumentRow>(
            `SELECT * FROM rag_document
              WHERE workspace_id = ?
              ORDER BY chunk_index, doc_id`,
            workspaceId,
          )
          .map(toDocument),
      );
    },

    async deleteDocuments(workspaceId, ids) {
      assertKey(workspaceId, 'workspaceId');
      if (ids.length === 0) return 0;
      return store.transactionalSync((tx) => {
        let removed = 0;
        for (const id of ids) {
          removed += tx.run(
            'DELETE FROM rag_document WHERE workspace_id = ? AND doc_id = ?',
            workspaceId,
            id,
          );
        }
        return removed;
      });
    },

    async putVectorRefs(workspaceId, refs) {
      assertKey(workspaceId, 'workspaceId');
      if (refs.length === 0) return;
      store.transactionalSync((tx) => {
        for (const ref of refs) {
          tx.run(
            `INSERT INTO rag_vector_ref (workspace_id, doc_id, vector_id)
             VALUES (?, ?, ?)
             ON CONFLICT(workspace_id, doc_id) DO UPDATE SET vector_id = excluded.vector_id`,
            workspaceId,
            ref.docId,
            ref.vectorId,
          );
        }
      });
    },

    async getVectorId(workspaceId, docId) {
      assertKey(workspaceId, 'workspaceId');
      const row = store.transactionalSync((tx) =>
        tx.get<{ vector_id: string }>(
          'SELECT vector_id FROM rag_vector_ref WHERE workspace_id = ? AND doc_id = ?',
          workspaceId,
          docId,
        ),
      );
      return row?.vector_id;
    },

    async resolveVectorIds(workspaceId, vectorIds) {
      assertKey(workspaceId, 'workspaceId');
      const out = new Map<string, string>();
      if (vectorIds.length === 0) return out;
      const placeholders = vectorIds.map(() => '?').join(', ');
      const rows = store.transactionalSync((tx) =>
        tx.all<{ doc_id: string; vector_id: string }>(
          `SELECT doc_id, vector_id FROM rag_vector_ref
            WHERE workspace_id = ? AND vector_id IN (${placeholders})`,
          workspaceId,
          ...vectorIds,
        ),
      );
      for (const row of rows) out.set(row.vector_id, row.doc_id);
      return out;
    },

    async deleteVectorRefs(workspaceId, docIds) {
      assertKey(workspaceId, 'workspaceId');
      if (docIds.length === 0) return;
      store.transactionalSync((tx) => {
        for (const docId of docIds) {
          tx.run(
            'DELETE FROM rag_vector_ref WHERE workspace_id = ? AND doc_id = ?',
            workspaceId,
            docId,
          );
        }
      });
    },

    async allocateVectorIds(workspaceId, count) {
      assertKey(workspaceId, 'workspaceId');
      if (!Number.isInteger(count) || count <= 0) {
        throw new Error('rag: allocateVectorIds requires a positive integer count');
      }
      return store.transactionalSync((tx) => {
        const row = tx.get<{ next_id: string }>(
          'SELECT next_id FROM rag_counter WHERE workspace_id = ?',
          workspaceId,
        );
        let next = row ? BigInt(row.next_id) : 1n;
        const ids: string[] = [];
        for (let i = 0; i < count; i++) {
          ids.push(next.toString());
          next += 1n;
        }
        tx.run(
          `INSERT INTO rag_counter (workspace_id, next_id) VALUES (?, ?)
           ON CONFLICT(workspace_id) DO UPDATE SET next_id = excluded.next_id`,
          workspaceId,
          next.toString(),
        );
        return ids;
      });
    },

    async getWorkspace(workspaceId) {
      assertKey(workspaceId, 'workspaceId');
      const row = store.transactionalSync((tx) =>
        tx.get<WorkspaceRow>('SELECT * FROM rag_workspace WHERE workspace_id = ?', workspaceId),
      );
      return row ? toRecord(row) : undefined;
    },

    async putWorkspace(record) {
      assertKey(record.workspaceId, 'workspaceId');
      store.transactionalSync((tx) => {
        tx.run(
          `INSERT INTO rag_workspace
            (workspace_id, embedding_model_id, dimension, index_id, open,
             snapshot_path, snapshot_digest, snapshot_generation, snapshot_created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(workspace_id) DO UPDATE SET
             embedding_model_id = excluded.embedding_model_id,
             dimension = excluded.dimension,
             index_id = excluded.index_id,
             open = excluded.open,
             snapshot_path = excluded.snapshot_path,
             snapshot_digest = excluded.snapshot_digest,
             snapshot_generation = excluded.snapshot_generation,
             snapshot_created_at = excluded.snapshot_created_at`,
          record.workspaceId,
          record.embeddingModelId,
          record.dimension,
          record.indexId ?? null,
          record.open ? 1 : 0,
          record.snapshotRef?.path ?? null,
          record.snapshotRef?.digest ?? null,
          record.snapshotRef?.generation ?? null,
          record.snapshotRef?.createdAt ?? null,
        );
      });
    },

    async listWorkspaces() {
      const rows = store.transactionalSync((tx) =>
        tx.all<WorkspaceRow>('SELECT * FROM rag_workspace ORDER BY workspace_id'),
      );
      return rows.map(toRecord);
    },

    async deleteWorkspace(workspaceId) {
      assertKey(workspaceId, 'workspaceId');
      store.transactionalSync((tx) => {
        tx.run('DELETE FROM rag_document WHERE workspace_id = ?', workspaceId);
        tx.run('DELETE FROM rag_vector_ref WHERE workspace_id = ?', workspaceId);
        tx.run('DELETE FROM rag_counter WHERE workspace_id = ?', workspaceId);
        tx.run('DELETE FROM rag_workspace WHERE workspace_id = ?', workspaceId);
      });
    },

    async close() {
      if (owned) await store.close();
    },
  };

  return api;
}

function toRecord(row: WorkspaceRow): RagWorkspaceRecord {
  const snapshotRef: RagSnapshotRef | undefined =
    row.snapshot_path !== null && row.snapshot_generation !== null && row.snapshot_created_at !== null
      ? {
          path: row.snapshot_path,
          ...(row.snapshot_digest !== null ? { digest: row.snapshot_digest } : {}),
          generation: row.snapshot_generation,
          createdAt: row.snapshot_created_at,
        }
      : undefined;
  return {
    workspaceId: row.workspace_id,
    embeddingModelId: row.embedding_model_id,
    dimension: row.dimension,
    ...(row.index_id !== null ? { indexId: row.index_id } : {}),
    open: row.open === 1,
    ...(snapshotRef !== undefined ? { snapshotRef } : {}),
  };
}

function toDocument(row: DocumentRow): RagDocument {
  return {
    id: row.doc_id,
    workspaceId: row.workspace_id,
    embeddingModelId: row.embedding_model_id,
    content: row.content,
    ...(row.metadata_json !== null
      ? { metadata: JSON.parse(row.metadata_json) as Record<string, unknown> }
      : {}),
    ...(row.source_ref !== null ? { sourceRef: row.source_ref } : {}),
    chunkIndex: row.chunk_index,
    ...(row.chunk_of !== null ? { chunkOf: row.chunk_of } : {}),
  };
}

function assertKey(value: string, label: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`rag: ${label} must be a non-empty string`);
  }
}
