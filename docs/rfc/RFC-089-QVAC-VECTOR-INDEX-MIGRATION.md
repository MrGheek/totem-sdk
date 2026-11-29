# RFC-089 — QVAC 0.25 Vector-Index Migration (RAG Surface Removal)

**Status:** Implemented (V1–V4) — `@qvac/sdk@0.25.0` pin, retrieval moved to `@totemsdk/intelligence/rag`, legacy `@totemsdk/qvac/rag` removed in the prerelease breaking change.
**Created:** 2026-11-29
**Scope:** `@totemsdk/qvac`, `@totemsdk/intelligence` (RAG contracts + content-access gate), `@totemsdk/storage`, `@totemsdk/agent-policy` (workspace entitlements)
**Related:** RFC-006 (landed QVAC inference integration), RFC-007 (Storage), RFC-077 (adaptive intelligence lifecycle: training/release). This RFC is about the **retrieval** surface, not training.

> **Baseline:** `@qvac/sdk@0.25.0` (published 2026-11-27) removes the nine `rag*` functions that `@totemsdk/qvac` has wrapped since 0.19.0. It replaces them with a stateful `createVectorIndex` / `loadVectorIndex` handle API plus `embedBatch`. The SDK currently pins `0.24.2` (the documented v0.24 line) precisely because a silent bump would leave `@totemsdk/qvac/rag` calling functions that no longer exist. This RFC defines the replacement before the pin moves.

## 1. Decision

Totem SHALL move retrieval onto the **0.25 vector-index surface** while keeping `@totemsdk/intelligence`'s RAG contracts and the content-access gate as the public, provider-neutral layer.

Three decisions are final for this RFC:

1. **The vector index is a storage engine, not the retrieval domain.** `VectorIndex` holds vectors keyed by unsigned 64-bit ids and nothing else. Documents, workspace metadata, rights and provenance stay in Totem (`@totemsdk/storage` Journal/`ArtifactStore` + a Totem-owned document map).
2. **Workspace isolation is structural, not advisory.** Each workspace gets its own index handle (or a clearly partitioned index family). A shared index with a metadata filter is **not** acceptable as the sole isolation mechanism; `filterSearchResults` remains defense-in-depth, never the boundary.
3. **`@totemsdk/qvac/vector` is stateful and host-only.** It is not a generic provider op: a `VectorIndex` is a live worker handle that outlives one `invoke()`. The adapter owns a handle registry; agents never reach it directly.

Because the SDK is prerelease, `@totemsdk/qvac/rag` is **removed in the same change** as the new backend lands. There is no compatibility adapter and no deprecation window: retrieval lives only in `@totemsdk/intelligence/rag`.

## 2. Why now

The 0.25 package exports show the break plainly:

| 0.24.x | 0.25.0 |
|---|---|
| `ragChunk`, `ragIngest`, `ragSearch`, `ragSaveEmbeddings`, `ragDeleteEmbeddings`, `ragReindex`, `ragListWorkspaces`, `ragCloseWorkspace`, `ragDeleteWorkspace` | removed |
| `createVectorIndex`, `loadVectorIndex` | added (worker-memory handles) |
| `embed` | `embed`, `embedBatch` |

The drift gate already reports this as a deliberate pin:

> *newer upstream line 0.25.0 is available; the adapter is pinned to 0.24.2 (track 0.24) … 0.25 removes the `rag*` surface*

Pinning 0.24 forever is not a strategy: it freezes the adapter out of upstream fixes and blocks the 0.25 training-adjacent improvements. This RFC is the exit.

## 3. Surface inventory and replacement

| 0.24 RAG op | 0.25 replacement | New owner |
|---|---|---|
| `ragChunk` | Totem-owned deterministic chunker (`chunkDocument`) | `@totemsdk/intelligence` |
| `ragIngest` | `embedBatch({ inputs })` → `index.add({ ids, vectors })` | `qvac/vector` + Totem document map |
| `ragSearch` | `embed({ text })` → `index.search({ query, k })` → hydrate docs | `qvac/vector` + Totem document map |
| `ragSaveEmbeddings` | `index.write({ path })` + `ArtifactStore` ref | `qvac/vector` + Storage |
| `ragDeleteEmbeddings` | `index.remove({ ids })` | `qvac/vector` |
| `ragReindex` | Totem rebuild from stored docs (new index + atomic swap) | `@totemsdk/intelligence` |
| `ragListWorkspaces` | Totem workspace registry (index map + manifests) | `@totemsdk/intelligence` |
| `ragCloseWorkspace` | `index.dispose()` (+ last snapshot) | `qvac/vector` |
| `ragDeleteWorkspace` | dispose + delete snapshots/docs + tombstone | `qvac/vector` + Storage |

`ragChunk` has no upstream equivalent. Its replacement must be versioned and vector-tested because chunk boundaries are now a Totem-normative choice.

## 4. Target architecture

```
@totemsdk/intelligence  (RagIndexBackend, content-access gate, chunker)
        │  workspace-scoped calls only
        ▼
@totemsdk/qvac/vector   (host-only handle registry; create/load/add/search/remove/write/dispose)
        │
        ▼
@qvac/sdk 0.25          createVectorIndex / loadVectorIndex / embedBatch
        │
        ▼
Totem Storage            documents, ids→docRef map, snapshots, rights, provenance
```

### 4.1 Provider-neutral backend

```ts
interface RagIndexBackend {
  ingest(input: {
    workspaceId: string;
    docs: RagDoc[];
    modelId: string;
    chunking?: ChunkingPolicy;
  }): Promise<{ ingested: number; ids: string[] }>;

  search(input: {
    workspaceId: string;
    query: string;
    modelId: string;
    k?: number;
  }): Promise<RagSearchResult[]>;

  delete(input: { workspaceId: string; ids: string[] }): Promise<number>;

  reindex(input: { workspaceId: string; modelId: string }): Promise<{ reindexed: number }>;

  listWorkspaces(): Promise<RagWorkspaceInfo[]>;

  closeWorkspace(input: { workspaceId: string; deleteOnClose?: boolean }): Promise<void>;

  deleteWorkspace(input: { workspaceId: string }): Promise<void>;
}
```

This mirrors the existing `TrainingPort` decision: the provider-neutral contract lives in `@totemsdk/intelligence`; QVAC is one implementation.

### 4.2 QVAC vector client

```ts
interface QvacVectorClient {
  create(input: { dim: number; storage?: VectorIndexStorage }): Promise<VectorIndex>;
  load(input: { path: string }): Promise<VectorIndex>;
  get(indexId: string): VectorIndex | undefined;
  disposeAll(): Promise<void>;
}

// VectorIndex (upstream 0.25): add / search / remove / contains / write / dispose
```

Requirements:

- Resolve `create`/`load` through the injected SDK, never a direct import.
- Keep a `Map<indexId, VectorIndex>` and a `Map<workspaceId, indexId>`; reject a lookup for a workspace the caller is not entitled to **before** touching the handle.
- Normalize vectors (L2) before `add`/`search` if the domain promises cosine similarity; `VectorIndex` is dot-product.
- Never reuse an id; never use `2^64 - 1` (`VECTOR_ID_RESERVED`).
- Treat `VECTOR_INDEX_NOT_FOUND` (worker restart) as recoverable only via `loadVectorIndex` from a snapshot; otherwise fail closed.

## 5. Workspace isolation and the content-access gate

The existing gate is the model:

- `ContentWorkspaceEntitlement.workspaceIds` is the entitlement source.
- `evaluateContentAccess()` rewrites or denies the request before the provider call.
- `filterSearchResults()` drops foreign-workspace hits as defense-in-depth.
- `failClosed: true` rejects no-provenance hits and non-array results.

The migration MUST preserve these properties:

1. **One index per `(workspaceId, embedding model)`** in the first implementation. A workspace never shares an index with another workspace.
2. The backend resolves `workspaceId` from the *authorized* decision, not from caller-supplied params; a caller cannot select another workspace's index by passing `workspaceId`.
3. `search` embeds the query once, searches only that workspace's index, then hydrates documents from Storage. If a hit's doc record lacks the workspace id, `failClosed` drops it.
4. `deleteWorkspace` removes the index, its snapshots and its document manifests, but retains digests/tombstones for provenance; it is not machine unlearning.
5. Per-document ids are allocated from a persisted per-workspace counter; the `id → docRef` map is in Storage, not in the index.

### 5.1 Threat notes

- A compromised embedding plugin can return wrong vectors; the index cannot prove document semantics. Treat retrieval as a *retrieval* claim, not truth.
- A snapshot is content-addressed bytes, not an access-control boundary. Restricted workspaces need encrypted snapshots and rights-bound retention.
- `write()` replaces an existing file; the adapter must write to a temp path and atomically rename, or use a new path per snapshot generation.

## 6. Persistence and recovery

- Snapshot with `index.write({ path })`; register the path/digest through `ArtifactStore` as a `TrainingArtifactRef`-style ref (workspace-scoped).
- On startup, `loadVectorIndex({ path })` for each workspace with a manifest; a missing snapshot for a non-empty manifest is **unknown**, not empty — fail closed and require a reindex.
- After a worker crash/restart, stale handles reject; dispose the registry and reload.
- `ragReindex` is Totem-owned: read the document manifests, `embedBatch`, create a fresh index, add, write a new snapshot, atomically swap the workspace pointer, dispose the old handle, retain the old snapshot ref for rollback.
- Index snapshots do not store IVF/staged-search settings; reapply them after load if the workspace configured them.

## 7. Compatibility and semver

| Change | Version |
|---|---|
| New `@totemsdk/qvac/vector` subpath; new `RagIndexBackend` type; chunker | `@totemsdk/qvac` minor (`0.3.0`), `@totemsdk/intelligence` minor (`0.3.0`) — 0.x breaking changes use minor per release policy |
| Delete `@totemsdk/qvac/rag` and its `rag*` domain wrappers | `@totemsdk/qvac` minor (prerelease breaking) |
| Snapshot bump to 0.25.0; remove `rag*` from the audit catalog | `@totemsdk/qvac` minor |

The SDK is prerelease: the old subpath is deleted in the same change as the new backend. Consumers migrate to `@totemsdk/intelligence/rag`; there is no shim.

## 8. Delivery stages

**V0 — Freeze and vectors (this RFC).** Ratify the backend interface, chunking policy, id allocation, snapshot/ref shape, workspace isolation rule and test vectors. No code.

**V1 — Vector client.** Vendored 0.25 vector types; `@totemsdk/qvac/vector` with injected SDK, handle registry, targeted cancel and `disposeAll`; tests with a fake handle (add/search/remove/write/load/restart). *Status (2026-11-29): implemented — `@totemsdk/qvac/vector` + `vendor/qvac-vector.ts` + fake-handle tests; the inference snapshot remains on 0.24.2 until V3/V4.*

**V2 — Totem retrieval backend.** `RagIndexBackend` in `@totemsdk/intelligence`; deterministic chunker; `id → docRef` map and snapshot refs in Storage; `embedBatch` ingestion; workspace registry. *Status (2026-11-29): implemented — `@totemsdk/intelligence/rag` with the `totem:chunking:v1` chunker, an in-memory `RagDocumentStore` reference and fake-vector tests; the QVAC 0.25 adapter wiring and SQLite store land with V3.*

**V3 — Wire and delete.** Add the QVAC 0.25 ports (`embed`/`embedBatch` → `RagEmbeddingPort`; `@totemsdk/qvac/vector` → `RagVectorPort`) and a durable `RagDocumentStore`. Delete `@totemsdk/qvac/rag` and the `domains/rag.ts` wrappers outright; keep `filterSearchResults` / `failClosed` on the new backend path. *Status (2026-11-29): implemented — `@totemsdk/qvac/retrieval`, the `0.25.0` pin, and `@totemsdk/storage/rag`'s SQLite `RagDocumentStore`.*

**V4 — Pin move.** `QVAC_API_SNAPSHOT` → `0.25.0` (track `0.25`), remove the nine `rag*` ops from the audit, `--strict-drift` clean. Publish the minor releases.

## 9. Mandatory test vectors

1. Ingest two documents in `ws-1` and one in `ws-2`; `ws-1` search never returns a `ws-2` hit.
2. A principal entitled to `ws-1` cannot open, search, delete or close `ws-2`.
3. `delete([id])` removes exactly that id; `contains` is false for it and true for the rest.
4. `write` → `load` preserves search results and `dim`; a corrupt snapshot fails closed.
5. Worker restart: old handle rejects `VECTOR_INDEX_NOT_FOUND`; reload from the last snapshot recovers; a missing snapshot with a non-empty manifest fails closed.
6. `ragChunk` vectors are byte-stable for the same policy and content.
7. `filterSearchResults` still drops no-provenance hits under `failClosed` and keeps the lenient default behavior.
8. Reserved id `2^64 - 1` is rejected; id counter exhaustion fails closed.
9. A long `add`/`search` can be cancelled by its `requestId`; cancellation does not corrupt the index.
10. `deleteWorkspace` removes docs, snapshots and the index; historical artifact digests/tombstones remain.
11. Embedding-dimension mismatch (`add` vs `create`) rejects and does not partially write.
12. The legacy `/rag` subpath and every `rag*` provider op are absent from the package exports and the drift catalog.

## 10. Open questions

1. **Chunking ownership:** keep the current chunker semantics as a versioned Totem policy (`totem:chunking:v1`), or align to a model tokenizer? The answer must be byte-stable for tests.
2. **Index granularity:** one index per workspace, or one per `(workspace, model)`? The latter handles model upgrades cleanly but multiplies handles.
3. **Id allocation:** monotonic u64 counter vs. a digest→u64 map. A digest map makes ids content-stable but risks collisions and reuse rules; the counter is simpler and supports deletion.
4. **Snapshot encryption:** which key/lease owns at-rest encryption for restricted workspaces, and how is it revoked?
5. **Model upgrade:** when the embedding model changes, re-embed everything, or keep per-model indexes and route by model id?
6. **`ragChunk` compatibility:** should the chunker live in `@totemsdk/intelligence` or a separate retrieval package to avoid growing the core?

**Decision rule:** do not move the pin to 0.25 until V1–V3 land and the isolation/restart vectors pass. Because the SDK is prerelease, the legacy `/rag` surface is deleted in the same change rather than carried as a shim.
