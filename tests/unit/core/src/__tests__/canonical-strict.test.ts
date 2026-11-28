/**
 * Strict canonical JSON + hash (TVI-A1) — golden vectors and negative cases.
 *
 * Golden digests are SHA3-256 computed independently (Python hashlib) so they
 * pin cross-language agreement, not just this implementation's self-consistency.
 */

import { canonicalJson, canonicalJsonStrict } from '../canonical.js';
import { hashCanonical, hashCanonicalStrict } from '../canonical-hash.js';

describe('canonicalJsonStrict — encoding (RFC 8785 JCS subset)', () => {
  it('sorts object keys and serializes nested values canonically', () => {
    expect(canonicalJsonStrict({ b: 2, a: [1, 'x'] })).toBe('{"a":[1,"x"],"b":2}');
    expect(canonicalJsonStrict({ beneficiary: 'ben1', amount: '5000000', nested: { k: 'v' } }))
      .toBe('{"amount":"5000000","beneficiary":"ben1","nested":{"k":"v"}}');
  });

  it('agrees with the legacy encoder on well-formed JSON values', () => {
    const values = [
      { b: 2, a: [1, 'x'] },
      [3, 1, 2],
      'plain string',
      42,
      true,
      null,
    ];
    for (const v of values) {
      expect(canonicalJsonStrict(v)).toBe(canonicalJson(v));
    }
  });

  it('rejects undefined', () => {
    expect(() => canonicalJsonStrict({ a: undefined })).toThrow(/undefined/);
  });

  it('rejects bigint', () => {
    expect(() => canonicalJsonStrict({ a: 100n })).toThrow(/bigint/);
  });

  it('rejects non-finite numbers', () => {
    expect(() => canonicalJsonStrict({ a: NaN })).toThrow(/non-finite/);
    expect(() => canonicalJsonStrict({ a: Infinity })).toThrow(/non-finite/);
  });

  it('rejects cyclic objects', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalJsonStrict(cyclic)).toThrow(/cyclic/);
  });
});

describe('hashCanonicalStrict — golden digests', () => {
  it('matches independently computed SHA3-256 golden vectors', () => {
    expect(hashCanonicalStrict('TOTEM_TEST_CANONICAL_V1', { b: 2, a: [1, 'x'] }))
      .toBe('0b01ea80b70943a653128f85fb40d9be902525c6f0828ea156db57c65cd17e1a');
    expect(hashCanonicalStrict('TOTEM_TEST_CANONICAL_V1', { beneficiary: 'ben1', amount: '5000000', nested: { k: 'v' } }))
      .toBe('ce5686c1327886144c41b4bd0db3e1aa933f1e682eb4c0ea7b027e9063cadba6');
    expect(hashCanonicalStrict('TOTEM_TEST_CANONICAL_V1', null))
      .toBe('3655d73a1bdb7395b10ccf52a15cf5038695825f5cab29531c596998b88c7132');
  });

  it('agrees with the legacy hash on well-formed values', () => {
    const value = { b: 2, a: [1, 'x'] };
    expect(hashCanonicalStrict('TOTEM_TEST_CANONICAL_V1', value))
      .toBe(hashCanonical('TOTEM_TEST_CANONICAL_V1', value));
  });

  it('rejects undefined through the strict path', () => {
    expect(() => hashCanonicalStrict('D', { a: undefined })).toThrow(/undefined/);
  });
});
