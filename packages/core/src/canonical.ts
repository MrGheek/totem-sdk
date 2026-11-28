/**
 * Canonical JSON + lowercase hex helpers (wasm-free).
 *
 * `hashCanonical` (which needs the WASM `sha3_256` kernel) lives in
 * `canonical-hash.ts`.
 */

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalJson).join(',') + ']'
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  const pairs = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
  return '{' + pairs.join(',') + '}'
}

/**
 * Strict canonical JSON — TVI-A1 "strict v2" encoding (RFC 8785 JCS subset).
 *
 * This is the *encoding* stage of the commitment pipeline; the semantic
 * *projection* (money → integer atom strings, etc.) happens before this and is
 * the schema's job. `canonicalJsonStrict` only guarantees deterministic,
 * byte-stable JSON and rejects ambiguous values that the legacy copy silently
 * mishandles:
 *
 *  - `undefined`  → throws (legacy coerces to the literal `"undefined"`)
 *  - `bigint`     → throws (the agent-policy legacy copy wraps it as
 *                   `{"__bigint":"…"}`; callers must convert to a decimal
 *                   string first)
 *  - non-finite numbers → throws
 *  - cyclic objects     → throws
 *  - symbols/functions  → throws
 *
 * Object keys are sorted by UTF-16 code unit, matching JCS. New commitments
 * MUST encode through this; legacy digests MUST NOT be re-encoded through it
 * (TVI-A2: legacy preimages are retained, never retro-fitted).
 */
export function canonicalJsonStrict(value: unknown): string {
  return serializeStrict(value, new Set<object>());
}

function serializeStrict(value: unknown, seen: Set<object>): string {
  if (value === undefined) {
    throw new Error('canonicalJsonStrict: undefined is not permitted (use null or omit the field)');
  }
  if (typeof value === 'bigint') {
    throw new Error('canonicalJsonStrict: bigint is not permitted (use a decimal string)');
  }
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('canonicalJsonStrict: non-finite number is not permitted');
    }
    return JSON.stringify(value);
  }
  if (typeof value !== 'object') {
    throw new Error(`canonicalJsonStrict: unsupported type ${typeof value}`);
  }
  if (seen.has(value)) {
    throw new Error('canonicalJsonStrict: cyclic value is not permitted');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return '[' + value.map((v) => serializeStrict(v, seen)).join(',') + ']';
    }
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const pairs = keys.map((k) => `${JSON.stringify(k)}:${serializeStrict(obj[k], seen)}`);
    return '{' + pairs.join(',') + '}';
  } finally {
    seen.delete(value);
  }
}
