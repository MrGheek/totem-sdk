/**
 * @totemsdk/intelligence/rag — RFC-089 V2 retrieval contracts and backend.
 *
 * Provider-neutral: documents and workspace isolation are Totem-owned; the
 * vector index is a pluggable storage engine over the surviving 0.25
 * embed/embedBatch + createVectorIndex primitives.
 */

export type {
  ChunkingPolicy,
  RagCloseWorkspaceInput,
  RagDeleteInput,
  RagDigest,
  RagDocument,
  RagDocumentStore,
  RagEmbeddingPort,
  RagIndexBackend,
  RagIndexBackendOptions,
  RagIngestInput,
  RagReindexInput,
  RagSearchHit,
  RagSearchInput,
  RagSnapshotRef,
  RagSourceDocument,
  RagVectorHit,
  RagVectorIndex,
  RagVectorPort,
  RagWorkspaceInfo,
  RagWorkspaceRecord,
} from './types.js';

export {
  TOTEM_CHUNKING_V1,
  chunkText,
  chunkingPolicyDigest,
  validateChunkingPolicy,
} from './chunking.js';
export { createMemoryRagDocumentStore } from './memory-store.js';
export type { MemoryRagDocumentStoreOptions } from './memory-store.js';
export { createRagIndexBackend } from './backend.js';
