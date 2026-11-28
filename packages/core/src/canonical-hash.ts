/**
 * Canonical JSON hashing (RFC-031 Fix A).
 *
 * Split out of `canonical.ts` so that `canonicalJson`/`toHex` are wasm-free:
 * only `hashCanonical` needs the WASM `sha3_256` kernel.
 */
import { sha3_256 } from './wasm-sync.js';
import { canonicalJson, canonicalJsonStrict, toHex } from './canonical.js';

export function hashCanonical(domain: string, value: unknown): string {
  const input = domain + canonicalJson(value);
  return toHex(sha3_256(new TextEncoder().encode(input)));
}

/**
 * Strict canonical hash (TVI-A1 strict v2 encoding).
 *
 * Same `H(domain ‖ canonicalJsonStrict(value))` construction as
 * `hashCanonical`, but through the strict encoder (rejects undefined/bigint/
 * cycles rather than silently diverging). New commitments use this; legacy
 * digests keep using `hashCanonical` with the frozen legacy encoder.
 */
export function hashCanonicalStrict(domain: string, value: unknown): string {
  const input = domain + canonicalJsonStrict(value);
  return toHex(sha3_256(new TextEncoder().encode(input)));
}
