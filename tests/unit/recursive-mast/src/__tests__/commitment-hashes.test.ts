/**
 * Golden vectors for the consolidated recursive-mast commitment hashes
 * (TVI Track A schemes B11–B15).
 *
 * Every digest here is computed INDEPENDENTLY via Python `hashlib.sha3_256`
 * over the exact byte preimage documented in each comment, so the TS
 * implementation is pinned against a non-TS oracle rather than itself.
 *
 * Conventions (TVI A1 §6):
 *   - B11/B15 canonical form: version(2B BE) ‖ domain(4B ASCII) ‖
 *     canonicalJsonStrict(payload) → sha3_256 → lowercase, unprefixed hex.
 *   - B12–B14 raw-byte forms: utf8(domain) ‖ content → sha3_256 →
 *     lowercase, unprefixed hex.
 */

import { sha3_256, toHex } from '@totemsdk/core';
import { canonicalHash } from '../canonical-encoding.js';
import { computeBundleHash, computeScriptHash } from '../content-keys.js';
import { computePolicyPackageHash } from '../policy-manifest.js';
import { computeKeyFingerprint } from '../encryption-envelope.js';
import { computeBranchInventoryHash } from '../branch-inventory.js';
import { computeCanonicalScriptHash } from '@totemsdk/kissvm';

const HEX64 = /^[0-9a-f]{64}$/;

describe('recursive-mast commitment hashes (TVI B11–B15)', () => {
  describe('B11 — canonicalHash (canonicalJsonStrict + version‖domain prefix)', () => {
    test('matches the Python hashlib.sha3_256 golden vector', () => {
      // Preimage bytes (hex):
      //   0001                                    = version 1 (2 bytes, big-endian)
      //   4d414e46                                = "MANF" (ASCII domain)
      //   {"active":true,"note":null,"policyId":"pol-1","version":1}
      const hash = canonicalHash('MANF', {
        policyId: 'pol-1',
        version: 1,
        active: true,
        note: null,
      });
      expect(toHex(hash)).toBe('0a33bd0046880125e897e3bd8a251fd85a8e24e78cc695bf84ecc1c25241881c');
      expect(toHex(hash)).toMatch(HEX64);
    });

    test('preserves null (does not drop it)', () => {
      const withNull = canonicalHash('MANF', { a: null, b: 1 });
      const preimage = new Uint8Array([
        0x00, 0x01, // version
        0x4d, 0x41, 0x4e, 0x46, // "MANF"
        ...new TextEncoder().encode('{"a":null,"b":1}'),
      ]);
      expect(toHex(withNull)).toBe(toHex(sha3_256(preimage)));
      // null is material: differs from dropping the field.
      expect(toHex(withNull)).not.toBe(toHex(canonicalHash('MANF', { b: 1 })));
    });

    test('rejects undefined rather than dropping it', () => {
      expect(() => canonicalHash('MANF', { a: undefined })).toThrow(/undefined/);
    });

    test('domain separates otherwise identical payloads', () => {
      const payload = { x: 1 };
      expect(toHex(canonicalHash('MANF', payload))).not.toBe(toHex(canonicalHash('BRIN', payload)));
    });
  });

  describe('B15 — computeBranchInventoryHash (inherits B11)', () => {
    test('matches the Python hashlib.sha3_256 golden vector', () => {
      // Preimage: version(0001) ‖ "BRIN"(42455249) ‖ canonicalJsonStrict(payload):
      //   {"branches":[{"action":"install","critical":true,"policyRoot":"0xroot",
      //    "recoveryPath":false,"role":"oem","scriptHash":"aa"},
      //    {"action":"restart","critical":false,"policyRoot":"0xroot",
      //    "recoveryPath":true,"role":null,"scriptHash":"bb"}],
      //    "createdAt":1700000000000,"epoch":0,"policyId":"pol-1",
      //    "policyRoot":"0x"+"ab"*32,"version":1}
      const hash = computeBranchInventoryHash({
        policyId: 'pol-1',
        version: 1,
        epoch: 0,
        policyRoot: '0x' + 'ab'.repeat(32),
        branches: [
          {
            scriptHash: 'aa',
            action: 'install',
            role: 'oem',
            policyRoot: '0xroot',
            critical: true,
            recoveryPath: false,
          },
          {
            scriptHash: 'bb',
            action: 'restart',
            // role omitted → mapped to null (preserved, not dropped)
            policyRoot: '0xroot',
            critical: false,
            recoveryPath: true,
          },
        ],
        createdAt: 1700000000000,
      });
      expect(toHex(hash)).toBe('6889b465e375f341830f852b86f9213bfe2f51156d2916eeaf08ffb1f5aa0d84');
      expect(toHex(hash)).toMatch(HEX64);
    });
  });

  describe('B12 — computePolicyPackageHash (registered domain)', () => {
    test('matches the Python hashlib.sha3_256 golden vector', () => {
      // Preimage text (utf8):
      //   "totem.policy.package.v1"
      //   + "RETURN TRUE\nASSERT SIGNEDBY(0xAA) RETURN TRUE"
      //   + "proof1\nproof2"
      //   + "metadata-v1"
      const hash = computePolicyPackageHash(
        ['RETURN TRUE', 'ASSERT SIGNEDBY(0xAA) RETURN TRUE'],
        ['proof1', 'proof2'],
        'metadata-v1',
      );
      expect(toHex(hash)).toBe('94638dcbf2566d5e2e64cf8cbaeaa058e7f79dba6003a1e8b58c38cad4973638');
      expect(toHex(hash)).toMatch(HEX64);
    });
  });

  describe('B13 — computeBundleHash (registered domain)', () => {
    test('matches the Python hashlib.sha3_256 golden vector', () => {
      // Preimage bytes (hex):
      //   746f74656d2e706f6c6963792e62756e646c652e7631 = "totem.policy.bundle.v1"
      //   dead                                             = manifest
      //   beef 01                                          = branches
      const hash = computeBundleHash(
        new Uint8Array([0xde, 0xad]),
        [new Uint8Array([0xbe, 0xef]), new Uint8Array([0x01])],
      );
      expect(toHex(hash)).toBe('ec0936ccff4d3526bb92ff2f2ca2e4172313568ecc04e94e6c6fecb4da0f4cb6');
      expect(toHex(hash)).toMatch(HEX64);
    });
  });

  describe('B14 — computeKeyFingerprint (registered domain)', () => {
    test('matches the Python hashlib.sha3_256 golden vector', () => {
      // Preimage bytes (hex):
      //   746f74656d2e706f6c6963792e6b65792d66696e6765727072696e742e7631
      //     = "totem.policy.key-fingerprint.v1"
      //   000102…1f = keyBytes (32 bytes)
      const keyBytes = new Uint8Array(Array.from({ length: 32 }, (_, i) => i));
      const hash = computeKeyFingerprint(keyBytes);
      expect(toHex(hash)).toBe('2d2bd0660297bd137df64d4c26880a343cf677cbe76b12ab3c7079d94dd833fc');
      expect(toHex(hash)).toMatch(HEX64);
    });
  });

  describe('Bucket A dedup — computeScriptHash delegates to kissvm', () => {
    test('computeScriptHash is byte-exact with kissvm computeCanonicalScriptHash', () => {
      const script = 'RETURN TRUE';
      // Bytes now; the kissvm leaf hash is uppercase hex, so compare case-insensitively.
      expect(toHex(computeScriptHash(script)).toLowerCase()).toBe(computeCanonicalScriptHash(script).toLowerCase());
      expect(toHex(computeScriptHash(script))).toMatch(/^[0-9a-f]{64}$/);
    });
  });
});
