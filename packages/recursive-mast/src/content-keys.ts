/**
 * Content-addressed key scheme for recursive MAST policy storage.
 *
 * Every object is addressed by its cryptographic hash, enabling
 * storage-agnostic retrieval across Hypercore, HTTP, filesystem,
 * or any other content-addressed backend.
 *
 * Key formats:
 *   policy:<policyId>:manifest:<version>
 *   script:<scriptHash>
 *   proof:<policyRoot>:<scriptHash>
 *   bundle:<bundleHash>
 */

import { sha3_256, bytesToHex, toHex, hexToBytes } from '@totemsdk/core';
import { computeCanonicalScriptHash } from '@totemsdk/kissvm';

export const KEY_PREFIX = {
  POLICY_MANIFEST: 'policy',
  MANIFEST_DIGEST: 'manifest',
  SCRIPT: 'script',
  PROOF: 'proof',
  BUNDLE: 'bundle',
} as const;

/** Registered domain-separation prefix for bundle hashes (TVI B13). */
const BUNDLE_HASH_DOMAIN = 'totem.policy.bundle.v1';

export interface ContentKey {
  prefix: string;
  parts: string[];
  key: string;
}

export function policyManifestKey(policyId: string, version: number): ContentKey {
  const parts = [KEY_PREFIX.POLICY_MANIFEST, policyId, 'manifest', String(version)];
  return { prefix: KEY_PREFIX.POLICY_MANIFEST, parts, key: parts.join(':') };
}

export function manifestDigestKey(digest: string): ContentKey {
  const parts = [KEY_PREFIX.MANIFEST_DIGEST, digest];
  return { prefix: KEY_PREFIX.MANIFEST_DIGEST, parts, key: parts.join(':') };
}

export function scriptKey(scriptHash: string): ContentKey {
  const parts = [KEY_PREFIX.SCRIPT, scriptHash];
  return { prefix: KEY_PREFIX.SCRIPT, parts, key: parts.join(':') };
}

export function proofKey(policyRoot: string, scriptHash: string): ContentKey {
  const parts = [KEY_PREFIX.PROOF, policyRoot, scriptHash];
  return { prefix: KEY_PREFIX.PROOF, parts, key: parts.join(':') };
}

export function bundleKey(bundleHash: string): ContentKey {
  const parts = [KEY_PREFIX.BUNDLE, bundleHash];
  return { prefix: KEY_PREFIX.BUNDLE, parts, key: parts.join(':') };
}

export function parseContentKey(key: string): ContentKey | null {
  const parts = key.split(':');
  if (parts.length < 2) return null;
  const prefix = parts[0];
  if (!Object.values(KEY_PREFIX).includes(prefix as typeof KEY_PREFIX[keyof typeof KEY_PREFIX])) {
    return null;
  }
  return { prefix, parts, key };
}

export function computeManifestDigest(manifestBytes: Uint8Array): string {
  return bytesToHex(sha3_256(manifestBytes));
}

/**
 * Bundle hash — SHA3-256 over `utf8(totem.policy.bundle.v1) ‖ manifest ‖ branches…`.
 * The registered domain prefix domain-separates bundle commitments from other
 * raw-byte hashes (TVI B13); the text form is lowercase, unprefixed hex.
 */
export function computeBundleHash(manifest: Uint8Array, branches: Uint8Array[]): Uint8Array {
  const parts: Uint8Array[] = [new TextEncoder().encode(BUNDLE_HASH_DOMAIN), manifest];
  for (const b of branches) parts.push(b);
  const totalLen = parts.reduce((s, p) => s + p.length, 0);
  const combined = new Uint8Array(totalLen);
  let offset = 0;
  for (const p of parts) {
    combined.set(p, offset);
    offset += p.length;
  }
  return sha3_256(combined);
}

export function computeScriptHash(script: string): Uint8Array {
  // RFC-018 P2-1: canonical MMR leaf hash so content keys match the MAST compiler.
  // kissvm returns the leaf hash as uppercase hex; return the raw digest bytes.
  return hexToBytes(computeCanonicalScriptHash(script));
}
