import { NettingError, pairPositions, planNetting } from '../netting.js';
import type { Atom, ClearingObligation } from '../netting.js';

let seq = 0;

function obligation(overrides: {
  obligationId: string;
  payer: string;
  payee: string;
  amountAtoms: Atom;
  assetId?: string;
  assetScale?: number;
  networkId?: string;
  nettingConsentDigest?: string;
}): ClearingObligation {
  seq += 1;
  return {
    obligationId: overrides.obligationId,
    networkId: overrides.networkId ?? 'minima:test',
    assetId: overrides.assetId ?? '0x00',
    assetScale: overrides.assetScale,
    payer: overrides.payer,
    payee: overrides.payee,
    amountAtoms: overrides.amountAtoms,
    nettingConsentDigest: overrides.nettingConsentDigest ?? '0x' + 'aa'.repeat(32),
  };
}

function capture(fn: () => unknown): NettingError {
  try {
    fn();
  } catch (error) {
    return error as NettingError;
  }
  throw new Error('expected the call to throw');
}

// §4 vector: A→B 1000, B→C 800, C→A 600.
const a2b = obligation({ obligationId: 'a-b', payer: 'A', payee: 'B', amountAtoms: 1000n });
const b2c = obligation({ obligationId: 'b-c', payer: 'B', payee: 'C', amountAtoms: 800n });
const c2a = obligation({ obligationId: 'c-a', payer: 'C', payee: 'A', amountAtoms: 600n });

describe('RFC-088 N0 netting planner — §4 conformance vectors', () => {
  it('nets A→B 1000, B→C 800, C→A 600 to net -400/+200/+200 and 2 transfers', () => {
    const plan = planNetting({ obligations: [a2b, b2c, c2a] });

    expect(plan.netPositions).toEqual([
      { participant: 'A', amount: -400n },
      { participant: 'B', amount: 200n },
      { participant: 'C', amount: 200n },
    ]);
    expect(plan.transfers).toEqual([
      { from: 'A', to: 'B', amount: 200n },
      { from: 'A', to: 'C', amount: 200n },
    ]);
    expect(plan.grossTotal).toBe(2400n);
    expect(plan.netTotal).toBe(400n);
    expect(plan.obligationsRoot).toMatch(/^0x[0-9a-f]{16}$/);
  });

  it('yields zero net and zero transfers for an equal 100/100/100 cycle', () => {
    const plan = planNetting({
      obligations: [
        obligation({ obligationId: 'a-b', payer: 'A', payee: 'B', amountAtoms: 100n }),
        obligation({ obligationId: 'b-c', payer: 'B', payee: 'C', amountAtoms: 100n }),
        obligation({ obligationId: 'c-a', payer: 'C', payee: 'A', amountAtoms: 100n }),
      ],
    });

    expect(plan.netPositions).toEqual([]);
    expect(plan.transfers).toEqual([]);
    expect(plan.grossTotal).toBe(300n);
    expect(plan.netTotal).toBe(0n);
  });

  it('produces the same root and plan across obligation permutations', () => {
    const planA = planNetting({ obligations: [a2b, b2c, c2a] });
    const planB = planNetting({ obligations: [c2a, a2b, b2c] });
    const planC = planNetting({ obligations: [b2c, c2a, a2b] });

    expect(planA.obligationsRoot).toBe(planB.obligationsRoot);
    expect(planA.obligationsRoot).toBe(planC.obligationsRoot);
    expect(planA.transfers).toEqual(planB.transfers);
    expect(planA.netPositions).toEqual(planC.netPositions);
  });

  it('rejects a duplicate obligation id', () => {
    const error = capture(() =>
      planNetting({ obligations: [a2b, { ...a2b }] }),
    );
    expect(error).toBeInstanceOf(NettingError);
    expect(error.code).toBe('DUPLICATE_OBLIGATION');
  });

  it('rejects a non-conserving position set', () => {
    const error = capture(() =>
      pairPositions(
        new Map<string, Atom>([
          ['A', -400n],
          ['B', 200n],
          ['C', 100n],
        ]),
      ),
    );
    expect(error).toBeInstanceOf(NettingError);
    expect(error.code).toBe('NON_CONSERVING');
  });

  it('rejects locked collateral 399 against a net debit of 400', () => {
    const error = capture(() =>
      planNetting({
        obligations: [a2b, b2c, c2a],
        lockedCollateral: new Map<string, Atom>([['A', 399n]]),
      }),
    );
    expect(error).toBeInstanceOf(NettingError);
    expect(error.code).toBe('INSUFFICIENT_COLLATERAL');

    // Exact coverage succeeds.
    expect(() =>
      planNetting({
        obligations: [a2b, b2c, c2a],
        lockedCollateral: new Map<string, Atom>([['A', 400n]]),
      }),
    ).not.toThrow();
  });

  it('never cancels mixed-asset obligations', () => {
    const error = capture(() =>
      planNetting({
        obligations: [
          obligation({ obligationId: 'x-1', payer: 'A', payee: 'B', amountAtoms: 1000n, assetId: '0x01' }),
          obligation({ obligationId: 'x-2', payer: 'B', payee: 'A', amountAtoms: 1000n, assetId: '0x02' }),
        ],
      }),
    );
    expect(error).toBeInstanceOf(NettingError);
    expect(error.code).toBe('MIXED_ASSET');
  });
});

describe('RFC-088 N0 netting planner — filtering', () => {
  it('excludes self-payments, missing consent, discharged and disputed obligations', () => {
    const plan = planNetting({
      obligations: [
        a2b,
        b2c,
        c2a,
        // self-payment
        obligation({ obligationId: 'self', payer: 'D', payee: 'D', amountAtoms: 500n }),
        // missing netting consent
        obligation({ obligationId: 'no-consent', payer: 'E', payee: 'F', amountAtoms: 500n, nettingConsentDigest: '' }),
        // already discharged
        obligation({ obligationId: 'done', payer: 'G', payee: 'H', amountAtoms: 500n }),
        // under dispute
        obligation({ obligationId: 'disputed', payer: 'I', payee: 'J', amountAtoms: 500n }),
      ],
      dischargedIds: ['done'],
      disputedIds: ['disputed'],
    });

    expect(plan.grossTotal).toBe(2400n);
    expect(plan.netPositions).toEqual([
      { participant: 'A', amount: -400n },
      { participant: 'B', amount: 200n },
      { participant: 'C', amount: 200n },
    ]);
    expect(plan.transfers).toEqual([
      { from: 'A', to: 'B', amount: 200n },
      { from: 'A', to: 'C', amount: 200n },
    ]);
  });

  it('excludes obligations whose asset scale does not match the batch scope', () => {
    const plan = planNetting({
      assetId: '0x00',
      assetScale: 0,
      obligations: [
        a2b,
        // same asset, different scale — excluded, never cancelled against a2b
        obligation({ obligationId: 'scaled', payer: 'B', payee: 'A', amountAtoms: 1000n, assetScale: 6 }),
      ],
    });

    expect(plan.grossTotal).toBe(1000n);
    expect(plan.netPositions).toEqual([
      { participant: 'A', amount: -1000n },
      { participant: 'B', amount: 1000n },
    ]);
  });

  it('preserves original rights by never netting out-of-network obligations', () => {
    const plan = planNetting({
      networkId: 'minima:test',
      assetId: '0x00',
      obligations: [
        a2b,
        obligation({ obligationId: 'other-net', payer: 'B', payee: 'A', amountAtoms: 1000n, networkId: 'minima:main' }),
      ],
    });

    expect(plan.grossTotal).toBe(1000n);
    expect(plan.transfers).toEqual([{ from: 'A', to: 'B', amount: 1000n }]);
  });
});
