/**
 * RFC-086 capital transition tests (§5 fixture).
 *
 * 1000 anchored → split 400/600, allocate 400 into a channel (3 fee → 397):
 * inputs 1000 == outputs 600 + 397 + fee 3. Channel close 397 → 200 + 197.
 * Rejects a 401 spend, nullifier replay, duplicate entitlements, a partial
 * split without change, and non-integer amounts.
 */

import {
  planCapitalTransition,
  capitalNullifier,
  consumedNullifiersOf,
} from '../capital-transition.js';
import type { CapitalInput, CapitalOutput } from '../capital-transition.js';

const H = (c: string) => '0x' + c.repeat(32);

function input(entitlementId: string, amountAtoms: string): CapitalInput {
  return { entitlementId, backingRef: `backing:${entitlementId}`, amountAtoms };
}

function output(entitlementId: string, kind: CapitalOutput['kind'], amountAtoms: string): CapitalOutput {
  return { entitlementId, kind, ownerRoot: H('aa'), amountAtoms, exitPlanHash: H('bb') };
}

const BASE = {
  transitionId: 't1',
  networkId: 'minima:test',
  assetId: '0x00',
  epoch: '5',
  authorizationDigest: H('cc'),
  expiryBlock: '1000',
};

describe('planCapitalTransition — RFC-086 §5 fixture', () => {
  it('anchors 1000 into 600 VTXO + 397 channel + 3 fee', () => {
    const t = planCapitalTransition({
      ...BASE,
      inputs: [input('anchor-1', '1000')],
      outputs: [output('vtxo-1', 'vtxo', '600'), output('channel-1', 'channel', '397')],
      feeAtoms: '3',
    });
    expect(t.inputs).toHaveLength(1);
    expect(t.outputs.map((o) => `${o.kind}:${o.amountAtoms}`)).toEqual(['vtxo:600', 'channel:397']);
    expect(t.feeAtoms).toBe('3');
  });

  it('closes a 397 channel into 200 + 197', () => {
    const t = planCapitalTransition({
      ...BASE,
      transitionId: 't2',
      inputs: [input('channel-1', '397')],
      outputs: [output('out-1', 'l1', '200'), output('out-2', 'l1', '197')],
      feeAtoms: '0',
    });
    expect(t.outputs.map((o) => o.amountAtoms)).toEqual(['200', '197']);
  });

  it('rejects a 401 spend (conservation)', () => {
    expect(() => planCapitalTransition({
      ...BASE,
      inputs: [input('x', '400')],
      outputs: [output('y', 'channel', '401')],
      feeAtoms: '0',
    })).toThrow(/conservation/);
  });

  it('rejects replay of an already-consumed nullifier', () => {
    const nullifier = capitalNullifier('anchor-1', '5');
    expect(() => planCapitalTransition({
      ...BASE,
      inputs: [input('anchor-1', '1000')],
      outputs: [output('y', 'vtxo', '1000')],
      feeAtoms: '0',
      consumedNullifiers: new Set([nullifier]),
    })).toThrow(/already consumed/);
  });

  it('rejects duplicate input and output entitlements', () => {
    expect(() => planCapitalTransition({
      ...BASE,
      inputs: [input('a', '500'), input('a', '500')],
      outputs: [output('y', 'vtxo', '1000')],
      feeAtoms: '0',
    })).toThrow(/duplicate input/);

    expect(() => planCapitalTransition({
      ...BASE,
      inputs: [input('a', '1000')],
      outputs: [output('y', 'vtxo', '500'), output('y', 'vtxo', '500')],
      feeAtoms: '0',
    })).toThrow(/duplicate output/);
  });

  it('rejects a partial split without change', () => {
    expect(() => planCapitalTransition({
      ...BASE,
      inputs: [input('a', '1000')],
      outputs: [output('y', 'vtxo', '400')],
      feeAtoms: '0',
    })).toThrow(/conservation/);
  });

  it('rejects non-integer amounts', () => {
    expect(() => planCapitalTransition({
      ...BASE,
      inputs: [input('a', '1.5')],
      outputs: [output('y', 'vtxo', '1.5')],
      feeAtoms: '0',
    })).toThrow(/integer/);
  });
});

describe('capitalNullifier', () => {
  it('is deterministic and epoch/entitlement sensitive', () => {
    expect(capitalNullifier('a', '5')).toBe(capitalNullifier('a', '5'));
    expect(capitalNullifier('a', '5')).not.toBe(capitalNullifier('a', '6'));
    expect(capitalNullifier('a', '5')).not.toBe(capitalNullifier('b', '5'));
  });

  it('consumedNullifiersOf lists the input nullifiers', () => {
    const t = planCapitalTransition({
      ...BASE,
      inputs: [input('a', '1000')],
      outputs: [output('y', 'vtxo', '1000')],
      feeAtoms: '0',
    });
    expect(consumedNullifiersOf(t)).toEqual([capitalNullifier('a', '5')]);
  });
});
