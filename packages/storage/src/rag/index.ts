/**
 * @totemsdk/storage/rag — durable retrieval persistence (RFC-089 V3).
 *
 * Contract types live in `@totemsdk/intelligence/rag`; this subpath supplies
 * the SQLite implementation on the SDK's storage engine.
 */

export { createSqliteRagDocumentStore } from './sqlite-store.js';
export type {
  SqliteRagDocumentStore,
  SqliteRagDocumentStoreOptions,
} from './sqlite-store.js';
export type {
  RagDocument,
  RagDocumentStore,
  RagSnapshotRef,
  RagWorkspaceRecord,
} from '@totemsdk/intelligence/rag';
