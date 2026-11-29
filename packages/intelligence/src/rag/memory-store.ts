/**
 * RFC-088 V2 — in-memory `RagDocumentStore`.
 *
 * Reference implementation for tests and the offline demo. A production store
 * (SQLite/Storage) must make `allocateVectorIds` + document/ref writes atomic;
 * this one is single-process and does not claim durability.
 */

import type {
  RagDocument,
  RagDocumentStore,
  RagWorkspaceRecord,
} from './types.js';

export interface MemoryRagDocumentStoreOptions {
  /** First id handed out for a workspace; defaults to 1. */
  readonly initialVectorId?: bigint;
}

export function createMemoryRagDocumentStore(
  options: MemoryRagDocumentStoreOptions = {},
): RagDocumentStore {
  const documents = new Map<string, Map<string, RagDocument>>();
  const vectorByDoc = new Map<string, Map<string, string>>();
  const workspaces = new Map<string, RagWorkspaceRecord>();
  const counters = new Map<string, bigint>();
  const initial = options.initialVectorId ?? 1n;

  const docsFor = (workspaceId: string) => {
    let map = documents.get(workspaceId);
    if (!map) {
      map = new Map();
      documents.set(workspaceId, map);
    }
    return map;
  };

  const refsFor = (workspaceId: string) => {
    let map = vectorByDoc.get(workspaceId);
    if (!map) {
      map = new Map();
      vectorByDoc.set(workspaceId, map);
    }
    return map;
  };

  const store: RagDocumentStore = {
    async putDocuments(docs) {
      for (const doc of docs) docsFor(doc.workspaceId).set(doc.id, doc);
    },

    async getDocuments(workspaceId, ids) {
      const map = documents.get(workspaceId);
      if (!map) return [];
      const out: RagDocument[] = [];
      for (const id of ids) {
        const doc = map.get(id);
        if (doc) out.push(doc);
      }
      return out;
    },

    async listDocuments(workspaceId) {
      const map = documents.get(workspaceId);
      return map ? [...map.values()] : [];
    },

    async deleteDocuments(workspaceId, ids) {
      const map = documents.get(workspaceId);
      if (!map) return 0;
      let removed = 0;
      for (const id of ids) if (map.delete(id)) removed += 1;
      return removed;
    },

    async putVectorRefs(workspaceId, refs) {
      const map = refsFor(workspaceId);
      for (const ref of refs) map.set(ref.docId, ref.vectorId);
    },

    async getVectorId(workspaceId, docId) {
      return vectorByDoc.get(workspaceId)?.get(docId);
    },

    async resolveVectorIds(workspaceId, vectorIds) {
      const map = vectorByDoc.get(workspaceId);
      const wanted = new Set(vectorIds);
      const out = new Map<string, string>();
      if (!map) return out;
      for (const [docId, vectorId] of map) {
        if (wanted.has(vectorId)) out.set(vectorId, docId);
      }
      return out;
    },

    async deleteVectorRefs(workspaceId, docIds) {
      const map = vectorByDoc.get(workspaceId);
      if (!map) return;
      for (const docId of docIds) map.delete(docId);
    },

    async allocateVectorIds(workspaceId, count) {
      if (!Number.isInteger(count) || count <= 0) {
        throw new Error('rag: allocateVectorIds requires a positive integer count');
      }
      let next = counters.get(workspaceId) ?? initial;
      const ids: string[] = [];
      for (let i = 0; i < count; i++) {
        ids.push(next.toString());
        next += 1n;
      }
      counters.set(workspaceId, next);
      return ids;
    },

    async getWorkspace(workspaceId) {
      return workspaces.get(workspaceId);
    },

    async putWorkspace(record) {
      workspaces.set(record.workspaceId, record);
    },

    async listWorkspaces() {
      return [...workspaces.values()];
    },

    async deleteWorkspace(workspaceId) {
      workspaces.delete(workspaceId);
      documents.delete(workspaceId);
      vectorByDoc.delete(workspaceId);
      counters.delete(workspaceId);
    },
  };

  return store;
}
