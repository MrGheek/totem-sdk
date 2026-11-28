/**
 * computeFactoryStateCommitment — determinism + golden vector (TVI-A1/A4).
 *
 * The golden digest was computed independently (Python hashlib.sha3_256 over
 * the exact JSON preimage) and pins code-unit key ordering. It deliberately
 * includes an uppercase key ("Charlie") to prove the sort is code-unit, not
 * the locale-dependent `localeCompare` that previously produced different
 * digests across machines.
 */

import { computeFactoryStateCommitment } from '../commitment.js';

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

const GOLDEN = '9905a68329d23c5f033201fdacb4d21e5b2a93a3007292e4d8dd065474b5b901';

describe('computeFactoryStateCommitment', () => {
  it('matches the independently computed golden vector (code-unit key order)', () => {
    const commitment = computeFactoryStateCommitment(
      'factory-1',
      3,
      { bob: 200n, alice: 300n, Charlie: 100n },
      ['vc-2', 'vc-1', 'vc-10'],
    );
    expect(toHex(commitment)).toBe(GOLDEN);
  });

  it('is invariant to input insertion order', () => {
    const a = computeFactoryStateCommitment(
      'factory-1',
      3,
      { bob: 200n, alice: 300n, Charlie: 100n },
      ['vc-2', 'vc-1', 'vc-10'],
    );
    const b = computeFactoryStateCommitment(
      'factory-1',
      3,
      { Charlie: 100n, alice: 300n, bob: 200n },
      ['vc-10', 'vc-2', 'vc-1'],
    );
    expect(toHex(a)).toBe(toHex(b));
  });

  it('changes on any material field change (mutation)', () => {
    const base = toHex(computeFactoryStateCommitment(
      'factory-1', 3, { alice: 300n, bob: 200n }, ['vc-1'],
    ));
    expect(toHex(computeFactoryStateCommitment(
      'factory-1', 4, { alice: 300n, bob: 200n }, ['vc-1'],
    ))).not.toBe(base);
    expect(toHex(computeFactoryStateCommitment(
      'factory-1', 3, { alice: 300n, bob: 201n }, ['vc-1'],
    ))).not.toBe(base);
    expect(toHex(computeFactoryStateCommitment(
      'factory-2', 3, { alice: 300n, bob: 200n }, ['vc-1'],
    ))).not.toBe(base);
    expect(toHex(computeFactoryStateCommitment(
      'factory-1', 3, { alice: 300n, bob: 200n }, ['vc-1', 'vc-2'],
    ))).not.toBe(base);
  });
});
