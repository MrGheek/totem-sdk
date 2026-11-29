/**
 * Vendored vector-index surface of `@qvac/sdk@0.25.x` — transcribed from
 * `dist/src/client/api/vector-index.d.ts` and
 * `@qvac/inference@0.25.0` `dist/schemas/vector-index.d.ts`.
 *
 * This is the *next* upstream line: the adapter's inference snapshot is still
 * pinned to 0.24.2, where the `rag*` ops exist. RFC-089 moves retrieval here.
 * Keep this file separate so the 0.24 audit does not depend on 0.25 symbols.
 */

export type VectorIndexStorage = 'f32' | 'q8' | 'q4' | 'turbovec-q4' | 'turbovec-q2';

/** The native index pads short result rows with this value, so it is not a valid id. */
export const VECTOR_ID_RESERVED = '18446744073709551615';

export type VectorId = string | number;

export interface VectorIndexHit {
  readonly id: string;
  readonly score: number;
}

export interface CreateVectorIndexParams {
  readonly dim: number;
  readonly storage?: VectorIndexStorage;
}

export interface LoadVectorIndexParams {
  readonly path: string;
}

export interface VectorIndexAddParams {
  readonly ids: readonly VectorId[];
  readonly vectors: readonly (readonly number[])[];
}

export interface VectorIndexIdsParams {
  readonly ids: readonly VectorId[];
}

export interface VectorIndexWriteParams {
  readonly path: string;
}

export type VectorIndexSearchParams =
  | { readonly query: readonly number[]; readonly k: number; readonly nProbe?: number }
  | { readonly queries: readonly (readonly number[])[]; readonly k: number; readonly nProbe?: number };

/**
 * A pending index operation. `requestId` is readable before the promise
 * settles, so the operation can be targeted with `cancel({ requestId })`.
 */
export type VectorIndexOperation<T> = Promise<T> & { readonly requestId: string };

/** A handle to a vector index that lives in worker memory (0.25 shape). */
export interface VectorIndex {
  readonly indexId: string;
  readonly dim: number;
  readonly storage: VectorIndexStorage | undefined;
  readonly length: number;
  add(params: VectorIndexAddParams, options?: unknown): VectorIndexOperation<{ length: number }>;
  search(
    params: VectorIndexSearchParams,
    options?: unknown,
  ): VectorIndexOperation<VectorIndexHit[] | VectorIndexHit[][]>;
  remove(params: VectorIndexIdsParams, options?: unknown): VectorIndexOperation<boolean[]>;
  contains(params: VectorIndexIdsParams, options?: unknown): VectorIndexOperation<boolean[]>;
  write(
    params: VectorIndexWriteParams,
    options?: unknown,
  ): VectorIndexOperation<{ path: string }>;
  dispose(options?: unknown): VectorIndexOperation<void>;
}

/** Structural subset of the 0.25 SDK used by `@totemsdk/qvac/vector`. */
export interface QvacVectorSdkLike {
  readonly version?: string;
  createVectorIndex(
    params: CreateVectorIndexParams,
    options?: unknown,
  ): VectorIndexOperation<VectorIndex> | Promise<VectorIndex>;
  loadVectorIndex(
    params: LoadVectorIndexParams,
    options?: unknown,
  ): VectorIndexOperation<VectorIndex> | Promise<VectorIndex>;
  /** Generic targeted cancel (0.25): `cancel({ requestId })`. */
  cancel?(params: { requestId: string }, options?: unknown): unknown;
}
