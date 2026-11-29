/**
 * RFC-088 V2 — provider-neutral retrieval contracts.
 *
 * The QVAC 0.25 vector index is a storage engine: it holds vectors keyed by
 * u64 ids and nothing else. This module defines the retrieval layer Totem
 * owns — documents, workspace records, the id→document map, embeddings and
 * snapshots — so the backend does not depend on QVAC or any other provider.
 *
 * Workspace isolation is structural: every call is scoped to one workspace
 * and one embedding model, and the backend never searches another workspace's
 * index. `filterSearchResults` in content-access.ts remains defense-in-depth.
 */

import type { CanonicalDigest } from '../training/canonical.js';

export type RagDigest = CanonicalDigest;

export interface RagDocument {
  readonly id: string;
  readonly workspaceId: string;
  readonly embeddingModelId: string;
  readonly content: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly sourceRef?: string;
  /** Position of this chunk inside its source document. */
  readonly chunkIndex: number;
  /** Digest of the source document, when the caller supplies one. */
  readonly chunkOf?: string;
}

export interface RagSourceDocument {
  readonly content: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly sourceRef?: string;
}

export interface ChunkingPolicy {
  readonly id: 'totem:chunking:v1';
  /** Maximum chunk size in Unicode code points. */
  readonly chunkSize: number;
  /** Code points repeated at the start of the next chunk. */
  readonly overlap: number;
  readonly splitStrategy: 'paragraph' | 'sentence' | 'fixed';
}

export interface RagSnapshotRef {
  readonly path: string;
  /** Optional content digest; the Storage bridge fills this when it reads the snapshot. */
  readonly digest?: string;
  readonly generation: number;
  readonly createdAt: number;
}

export interface RagWorkspaceRecord {
  readonly workspaceId: string;
  readonly embeddingModelId: string;
  readonly dimension: number;
  readonly indexId?: string;
  readonly open: boolean;
  readonly snapshotRef?: RagSnapshotRef;
}

export interface RagWorkspaceInfo extends RagWorkspaceRecord {
  readonly documents: number;
}

export interface RagSearchHit {
  readonly doc: RagDocument;
  readonly score: number;
}

export interface RagIngestInput {
  readonly workspaceId: string;
  readonly embeddingModelId: string;
  readonly documents: readonly RagSourceDocument[];
  readonly chunking?: ChunkingPolicy;
}

export interface RagSearchInput {
  readonly workspaceId: string;
  readonly embeddingModelId: string;
  readonly query: string;
  readonly k?: number;
}

export interface RagDeleteInput {
  readonly workspaceId: string;
  readonly ids: readonly string[];
}

export interface RagReindexInput {
  readonly workspaceId: string;
  readonly embeddingModelId: string;
}

export interface RagCloseWorkspaceInput {
  readonly workspaceId: string;
  readonly deleteOnClose?: boolean;
}

/** Embedding boundary. The QVAC adapter maps this onto embed / embedBatch. */
export interface RagEmbeddingPort {
  embed(input: { modelId: string; text: string }): Promise<readonly number[]>;
  embedBatch(input: {
    modelId: string;
    texts: readonly string[];
  }): Promise<readonly (readonly number[])[]>;
}

export interface RagVectorHit {
  readonly id: string;
  readonly score: number;
}

/**
 * The vector-index surface the backend needs. `@totemsdk/qvac/vector` is one
 * implementation; a test fake is another.
 */
export interface RagVectorIndex {
  readonly indexId: string;
  readonly dim: number;
  add(input: {
    ids: readonly string[];
    vectors: readonly (readonly number[])[];
  }): Promise<unknown>;
  search(input: {
    query: readonly number[];
    k: number;
  }): Promise<readonly RagVectorHit[]>;
  remove(input: { ids: readonly string[] }): Promise<readonly boolean[]>;
  write(input: { path: string }): Promise<{ path: string }>;
  dispose(): Promise<unknown>;
}

export interface RagVectorPort {
  create(input: { dim: number; storage?: string }): Promise<RagVectorIndex>;
  load(input: { path: string }): Promise<RagVectorIndex>;
  get(indexId: string): RagVectorIndex | undefined;
  dispose(indexId: string): Promise<boolean>;
}

/**
 * Persistence boundary. A SQLite/Storage implementation owns the transaction
 * that allocates vector ids and writes the document + ref rows together.
 */
export interface RagDocumentStore {
  putDocuments(docs: readonly RagDocument[]): Promise<void>;
  getDocuments(workspaceId: string, ids: readonly string[]): Promise<readonly RagDocument[]>;
  listDocuments(workspaceId: string): Promise<readonly RagDocument[]>;
  deleteDocuments(workspaceId: string, ids: readonly string[]): Promise<number>;

  putVectorRefs(
    workspaceId: string,
    refs: readonly { docId: string; vectorId: string }[],
  ): Promise<void>;
  getVectorId(workspaceId: string, docId: string): Promise<string | undefined>;
  resolveVectorIds(
    workspaceId: string,
    vectorIds: readonly string[],
  ): Promise<ReadonlyMap<string, string>>;
  deleteVectorRefs(workspaceId: string, docIds: readonly string[]): Promise<void>;
  /** Atomically allocate `count` decimal u64 ids for this workspace. */
  allocateVectorIds(workspaceId: string, count: number): Promise<readonly string[]>;

  getWorkspace(workspaceId: string): Promise<RagWorkspaceRecord | undefined>;
  putWorkspace(record: RagWorkspaceRecord): Promise<void>;
  listWorkspaces(): Promise<readonly RagWorkspaceRecord[]>;
  deleteWorkspace(workspaceId: string): Promise<void>;
}

export interface RagIndexBackendOptions {
  readonly embeddings: RagEmbeddingPort;
  readonly vectors: RagVectorPort;
  readonly store: RagDocumentStore;
  /** Domain-separated canonical digest used for document ids. */
  readonly digest: RagDigest;
  readonly chunking?: ChunkingPolicy;
  /** Directory for snapshots; omit to disable snapshotting. */
  readonly snapshotDir?: string;
  readonly now?: () => number;
  readonly onLog?: (level: string, message: string, context?: unknown) => void;
}

export interface RagIndexBackend {
  ingest(input: RagIngestInput): Promise<{ ingested: number; ids: readonly string[] }>;
  search(input: RagSearchInput): Promise<readonly RagSearchHit[]>;
  delete(input: RagDeleteInput): Promise<number>;
  reindex(input: RagReindexInput): Promise<{ reindexed: number }>;
  listWorkspaces(): Promise<readonly RagWorkspaceInfo[]>;
  closeWorkspace(input: RagCloseWorkspaceInput): Promise<void>;
  deleteWorkspace(input: { workspaceId: string }): Promise<void>;
}
