/**
 * RFC-084 §6 fixture: 3 participants, 300 atoms total; free A/B/C = 60/50/70,
 * child A/B = 120 (sum 300). A transfers 20 within the child → entitlements
 * 40/80 while the parent free allocation is unchanged. Parent escape materializes
 * 60/50/70 free + 120 child-locked, never redistributing the 120.
 */

import {
  validateFactoryExposure,
  planFactoryEscape,
  applyChildTransfer,
  computeExposureRoots,
} from '../exposure.js';
import type { FactoryExposureModel } from '../exposure.js';

function model(overrides: Partial<FactoryExposureModel> = {}): FactoryExposureModel {
  return {
    factoryId: 'factory-1',
    fundingCoinId: '0x' + 'aa'.repeat(32),
    epoch: '1',
    sequence: '1',
    confirmedBackingAtoms: '300',
    freeBalances: { A: '60', B: '50', C: '70' },
    children: [{ childId: 'child-1', lockedAtoms: '120', entitlements: { A: '60', B: '60' } }],
    reservedFeeAtoms: '0',
    ...overrides,
  };
}

describe('RFC-084 factory exposure — §6 fixture', () => {
  it('conserves 300 = free 180 + child 120 + fee 0', () => {
    expect(() => validateFactoryExposure(model())).not.toThrow();
  });

  it('materializes free balances and a child-locked output on escape', () => {
    const outputs = planFactoryEscape(model());
    expect(outputs).toEqual([
      { kind: 'free', partyId: 'A', amountAtoms: '60' },
      { kind: 'free', partyId: 'B', amountAtoms: '50' },
      { kind: 'free', partyId: 'C', amountAtoms: '70' },
      { kind: 'child-locked', childId: 'child-1', amountAtoms: '120' },
    ]);
    const total = outputs.reduce((sum, o) => sum + BigInt(o.amountAtoms), 0n);
    expect(total).toBe(300n);
  });

  it('keeps the parent allocation unchanged across a child-internal transfer', () => {
    const next = applyChildTransfer(model(), 'child-1', 'A', 'B', '20');
    expect(next.freeBalances).toEqual({ A: '60', B: '50', C: '70' });
    expect(next.children[0].entitlements).toEqual({ A: '40', B: '80' });
    expect(next.children[0].lockedAtoms).toBe('120');
    // Escape output amount for the child is still 120 (never redistributed).
    const childOut = planFactoryEscape(next).find((o) => o.kind === 'child-locked');
    expect(childOut?.amountAtoms).toBe('120');
  });

  it('rejects a 301 total (conservation)', () => {
    expect(() => validateFactoryExposure(model({ confirmedBackingAtoms: '301' }))).toThrow(/conservation/);
  });

  it('rejects a parent allocation that omits the child (conservation)', () => {
    expect(() => validateFactoryExposure(model({ children: [] }))).toThrow(/conservation/);
  });

  it('rejects duplicate child encumbrances', () => {
    expect(() => validateFactoryExposure(model({
      children: [
        { childId: 'child-1', lockedAtoms: '60', entitlements: { A: '60' } },
        { childId: 'child-1', lockedAtoms: '60', entitlements: { A: '60' } },
      ],
    }))).toThrow(/duplicate child/);
  });

  it('rejects a child whose entitlements do not sum to its locked principal', () => {
    expect(() => validateFactoryExposure(model({
      children: [{ childId: 'child-1', lockedAtoms: '120', entitlements: { A: '60', B: '50' } }],
    }))).toThrow(/entitlements sum/);
  });

  it('rejects an underfunded child transfer', () => {
    expect(() => applyChildTransfer(model(), 'child-1', 'A', 'B', '61')).toThrow(/underfunded/);
  });

  it('computes deterministic exposure roots', () => {
    const a = computeExposureRoots(model());
    const b = computeExposureRoots(model({ freeBalances: { C: '70', A: '60', B: '50' } }));
    expect(a.freeAllocationRoot).toBe(b.freeAllocationRoot);
    expect(a.freeAllocationRoot).toMatch(/^[0-9a-f]{64}$/);
    expect(a.childAllocationRoot).toMatch(/^[0-9a-f]{64}$/);
  });
});
