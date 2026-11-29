/**
 * @module @totemsdk/qvac/retrieval
 *
 * RFC-088 V3 — QVAC 0.25 ports for `@totemsdk/intelligence/rag`.
 *
 * Two adapters, no RAG domain:
 *  - embedding: `embed` / `embedBatch` → `RagEmbeddingPort`
 *  - vectors: `@totemsdk/qvac/vector` → `RagVectorPort`
 *
 * The document/workspace/snapshot layer is Totem-owned in intelligence. QVAC
 * 0.25 has no `rag*` functions; this module never calls them.
 */

import type {
  RagEmbeddingPort,
  RagVectorHit,
  RagVectorIndex,
  RagVectorPort,
} from '@totemsdk/intelligence/rag';
import type { QvacVectorClient, VectorIndex, VectorIndexStorage } from './vector.js';

/** Structural subset of the 0.25 embedding surface. */
export interface QvacEmbeddingSdkLike {
  embed(
    params: { modelId: string; text: string },
    options?: unknown,
  ): Promise<{ embedding: readonly number[] }>;
  embedBatch?(
    params: { modelId: string; inputs: readonly string[] },
    options?: unknown,
  ): Promise<{ embedding: readonly (readonly number[])[] }>;
}

export interface QvacRagEmbeddingPortOptions {
  readonly sdk: QvacEmbeddingSdkLike;
}

/**
 * Map QVAC embeddings onto the provider-neutral `RagEmbeddingPort`. When the
 * injected SDK has no `embedBatch` (older surface), fall back to sequential
 * `embed` calls rather than failing the whole ingest.
 */
export function createQvacRagEmbeddingPort(
  options: QvacRagEmbeddingPortOptions,
): RagEmbeddingPort {
  const sdk = options.sdk;

  async function embedOne(modelId: string, text: string): Promise<readonly number[]> {
    const result = await sdk.embed({ modelId, text });
    if (!result || !Array.isArray(result.embedding)) {
      throw new Error('qvac/retrieval: embed returned no embedding');
    }
    return result.embedding;
  }

  return {
    embed({ modelId, text }) {
      return embedOne(modelId, text);
    },

    async embedBatch({ modelId, texts }) {
      if (typeof sdk.embedBatch !== 'function') {
        const out: Array<readonly number[]> = [];
        for (const text of texts) out.push(await embedOne(modelId, text));
        return out;
      }
      const result = await sdk.embedBatch({ modelId, inputs: texts });
      if (!result || !Array.isArray(result.embedding) || result.embedding.length !== texts.length) {
        throw new Error('qvac/retrieval: embedBatch returned a mismatched embedding array');
      }
      return result.embedding;
    },
  };
}

/** Map the host-only vector client onto the provider-neutral `RagVectorPort`. */
export function createQvacRagVectorPort(client: QvacVectorClient): RagVectorPort {
  return {
    create(input) {
      return client
        .create({
          dim: input.dim,
          ...(input.storage !== undefined
            ? { storage: input.storage as VectorIndexStorage }
            : {}),
        })
        .then(adaptHandle);
    },

    load(input) {
      return client.load({ path: input.path }).then(adaptHandle);
    },

    get(indexId) {
      const handle = client.get(indexId);
      return handle ? adaptHandle(handle) : undefined;
    },

    dispose(indexId) {
      return client.dispose(indexId);
    },
  };
}

function adaptHandle(handle: VectorIndex): RagVectorIndex {
  return {
    indexId: handle.indexId,
    dim: handle.dim,
    add(input) {
      return handle.add({
        ids: [...input.ids],
        vectors: input.vectors.map((row) => [...row]),
      });
    },
    search(input) {
      // The backend only issues a single query; the 0.25 handle also supports
      // batch search, which is intentionally not exposed here.
      return handle.search({ query: [...input.query], k: input.k }) as Promise<
        readonly RagVectorHit[]
      >;
    },
    remove(input) {
      return handle.remove({ ids: [...input.ids] });
    },
    write(input) {
      return handle.write({ path: input.path });
    },
    dispose() {
      return handle.dispose();
    },
  };
}
