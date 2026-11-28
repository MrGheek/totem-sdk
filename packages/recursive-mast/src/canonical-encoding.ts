/**
 * Canonical manifest encoding — deterministic serialization for
 * policy manifests, branch inventories, and availability receipts.
 *
 * Replaces ad-hoc JSON.stringify() with a formally specified canonical
 * binary encoding that produces identical output across implementations.
 *
 * Encoding rules:
 *   1. Schema version prefix (2 bytes, big-endian u16)
 *   2. Domain-separation prefix (4 bytes, ASCII)
 *   3. Payload encoding: `canonicalJsonStrict` (RFC 8785 JCS subset) —
 *      object keys sorted by UTF-16 code unit, no whitespace, and
 *      `undefined`/`bigint`/non-finite numbers/cycles rejected. `null`
 *      is preserved (not dropped). Callers project values (e.g. bigint →
 *      decimal string) before encoding.
 *   4. Hash algorithm: SHA3-256
 *   5. Hex form: lowercase, unprefixed
 *
 * The canonical form is:
 *   schema_version(2) || domain(4) || canonicalJsonStrict(payload)
 */

import { sha3_256, toHex, canonicalJsonStrict } from '@totemsdk/core';

export const CANONICAL_ENCODING_VERSION = 1;

export type EncodingDomain =
  | 'MANF'  // Policy manifest
  | 'BRIN'  // Branch inventory
  | 'AVRC'  // Availability receipt
  | 'SREQ'  // Signing request
  | 'SRES'  // Signing response
  | 'EVID'  // Evidence
  | 'BUND'; // Bundle

function encodeDomain(domain: EncodingDomain): Uint8Array {
  return new TextEncoder().encode(domain);
}

function encodeVersion(version: number): Uint8Array {
  const buf = new Uint8Array(2);
  buf[0] = (version >> 8) & 0xff;
  buf[1] = version & 0xff;
  return buf;
}

export function canonicalSerialize(
  domain: EncodingDomain,
  payload: Record<string, unknown>,
  version: number = CANONICAL_ENCODING_VERSION,
): Uint8Array {
  const json = canonicalJsonStrict(payload);
  const jsonBytes = new TextEncoder().encode(json);

  const versionBytes = encodeVersion(version);
  const domainBytes = encodeDomain(domain);

  const total = new Uint8Array(versionBytes.length + domainBytes.length + jsonBytes.length);
  total.set(versionBytes, 0);
  total.set(domainBytes, versionBytes.length);
  total.set(jsonBytes, versionBytes.length + domainBytes.length);

  return total;
}

export function canonicalHash(
  domain: EncodingDomain,
  payload: Record<string, unknown>,
  version: number = CANONICAL_ENCODING_VERSION,
): string {
  const serialized = canonicalSerialize(domain, payload, version);
  return toHex(sha3_256(serialized));
}

export function canonicalSign(
  domain: EncodingDomain,
  payload: Record<string, unknown>,
  signFn: (data: Uint8Array) => Uint8Array | Promise<Uint8Array>,
  version: number = CANONICAL_ENCODING_VERSION,
): Promise<Uint8Array> {
  const serialized = canonicalSerialize(domain, payload, version);
  const result = signFn(serialized);
  return result instanceof Uint8Array ? Promise.resolve(result) : result;
}

export function canonicalVerify(
  domain: EncodingDomain,
  payload: Record<string, unknown>,
  signature: Uint8Array,
  verifyFn: (data: Uint8Array, sig: Uint8Array) => boolean | Promise<boolean>,
  version: number = CANONICAL_ENCODING_VERSION,
): Promise<boolean> {
  const serialized = canonicalSerialize(domain, payload, version);
  const result = verifyFn(serialized, signature);
  return result instanceof Promise ? result : Promise.resolve(result);
}
