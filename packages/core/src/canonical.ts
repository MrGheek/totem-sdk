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
 *  - unsafe integers    → throws (beyond Number.MAX_SAFE_INTEGER precision is lost)
 *  - cyclic objects     → throws
 *  - symbols/functions  → throws
 *  - sparse arrays      → throws (`Array.prototype.map` silently skips holes)
 *  - non-plain objects  → throws (Date/Map/Set/class instances have no
 *                         unambiguous JSON form)
 *  - lone Unicode surrogates in strings or keys → throws (not valid UTF-8)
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
  if (typeof value === 'string') {
    assertWellFormedUnicode(value, 'string');
    return JSON.stringify(value);
  }
  if (typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('canonicalJsonStrict: non-finite number is not permitted');
    }
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw new Error(
        'canonicalJsonStrict: unsafe integer is not permitted (use a decimal string beyond 2^53-1)',
      );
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
      const parts: string[] = [];
      for (let i = 0; i < value.length; i++) {
        // `map` skips holes, which would silently emit invalid JSON like
        // `[1,,3]`. Reject the hole instead.
        if (!Object.prototype.hasOwnProperty.call(value, i)) {
          throw new Error(`canonicalJsonStrict: sparse array hole at index ${i}`);
        }
        parts.push(serializeStrict(value[i], seen));
      }
      return '[' + parts.join(',') + ']';
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      const name = (value as { constructor?: { name?: unknown } }).constructor?.name;
      throw new Error(
        `canonicalJsonStrict: non-plain object${typeof name === 'string' ? ` (${name})` : ''} is not permitted`,
      );
    }
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const pairs = keys.map((k) => {
      assertWellFormedUnicode(k, 'object key');
      return `${JSON.stringify(k)}:${serializeStrict(obj[k], seen)}`;
    });
    return '{' + pairs.join(',') + '}';
  } finally {
    seen.delete(value);
  }
}

/**
 * JCS requires valid Unicode. `JSON.stringify` escapes lone surrogates, which
 * is not valid UTF-8 and differs across encoders; reject them explicitly.
 */
function assertWellFormedUnicode(value: string, label: string): void {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new Error(
          `canonicalJsonStrict: ${label} contains a lone high surrogate at index ${i}`,
        );
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new Error(
        `canonicalJsonStrict: ${label} contains a lone low surrogate at index ${i}`,
      );
    }
  }
}
