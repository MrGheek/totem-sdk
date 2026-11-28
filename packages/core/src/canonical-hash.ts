/**
 * Canonical JSON hashing (RFC-031 Fix A).
 *
 * Uses the pure-JS Noble SHA3-256 kernel (synchronous, WASM-free) so the
 * canonicalization path never depends on the async WASM init. The WASM kernel
 * in `wasm-sync.js` remains for bulk/Rust paths (MMR, mining). Both are
 * standard SHA3-256 and are proven byte-agreeing (cross-language vectors).
 */
import { sha3_256 } from '@noble/hashes/sha3.js';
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
