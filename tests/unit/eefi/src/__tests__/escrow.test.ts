/**
 * RFC-087 ESC-1 evidence-conditioned escrow tests.
 *
 * Buyer funds 100, price 30 per verified milestone: release 30 (remain 70);
 * duplicate observation never double-releases; disputed freezes; expiry refunds;
 * release is capped at the remaining principal; conservation holds.
 */

import { applyEefiEscrowObservation, createEefiEscrow } from '../escrow.js';

function escrow(overrides: { principalAtoms?: string; pricePerReleaseAtoms?: string } = {}) {
  return createEefiEscrow({
    escrowId: 'e1',
    principalAtoms: overrides.principalAtoms ?? '100',
    pricePerReleaseAtoms: overrides.pricePerReleaseAtoms ?? '30',
    payerId: 'buyer',
    beneficiaryId: 'provider',
    expiryBlock: '1000',
  });
}

describe('ESC-1 — evidence-conditioned escrow', () => {
  it('releases 30 on a verified accepted milestone, leaving 70', () => {
    const plan = applyEefiEscrowObservation({
      state: escrow(),
      observation: { observationId: 'm1', accepted: true },
      currentBlock: 10n,
    });
    expect(plan.releasedNowAtoms).toBe('30');
    expect(plan.remainingAtoms).toBe('70');
    expect(plan.state.releasedAtoms).toBe('30');
    expect(plan.state.releasedCount).toBe(1);
    expect(plan.state.status).toBe('active');
  });

  it('rejects a duplicate observation (no double release)', () => {
    const first = applyEefiEscrowObservation({
      state: escrow(),
      observation: { observationId: 'm1', accepted: true },
      currentBlock: 10n,
    }).state;
    const second = applyEefiEscrowObservation({
      state: first,
      observation: { observationId: 'm1', accepted: true },
      currentBlock: 11n,
    });
    expect(second.releasedNowAtoms).toBe('0');
    expect(second.reasonCodes).toContain('duplicate-observation');
  });

  it('freezes the escrow on a disputed observation', () => {
    const plan = applyEefiEscrowObservation({
      state: escrow(),
      observation: { observationId: 'm1', accepted: false, disputed: true },
      currentBlock: 10n,
    });
    expect(plan.state.status).toBe('disputed');
    expect(plan.releasedNowAtoms).toBe('0');
    expect(plan.remainingAtoms).toBe('100');
  });

  it('refunds the remainder at expiry', () => {
    const plan = applyEefiEscrowObservation({
      state: escrow(),
      observation: { observationId: 'm1', accepted: true },
      currentBlock: 1000n,
    });
    expect(plan.state.status).toBe('refunded');
    expect(plan.releasedNowAtoms).toBe('0');
    expect(plan.remainingAtoms).toBe('0');
  });

  it('caps the final release at the remaining principal and settles', () => {
    const state = escrow({ principalAtoms: '100', pricePerReleaseAtoms: '60' });
    const first = applyEefiEscrowObservation({ state, observation: { observationId: 'a', accepted: true }, currentBlock: 10n });
    expect(first.releasedNowAtoms).toBe('60');
    const second = applyEefiEscrowObservation({ state: first.state, observation: { observationId: 'b', accepted: true }, currentBlock: 11n });
    expect(second.releasedNowAtoms).toBe('40');
    expect(second.state.status).toBe('settled');
  });

  it('does not release an unaccepted observation', () => {
    const plan = applyEefiEscrowObservation({
      state: escrow(),
      observation: { observationId: 'm1', accepted: false },
      currentBlock: 10n,
    });
    expect(plan.releasedNowAtoms).toBe('0');
    expect(plan.reasonCodes).toContain('not-accepted');
  });

  it('preserves conservation (released + remaining == principal)', () => {
    const plan = applyEefiEscrowObservation({
      state: escrow(),
      observation: { observationId: 'm1', accepted: true },
      currentBlock: 10n,
    });
    expect(BigInt(plan.state.releasedAtoms) + BigInt(plan.remainingAtoms)).toBe(100n);
  });

  it('is inert once terminal', () => {
    const refunded = applyEefiEscrowObservation({
      state: escrow(),
      observation: { observationId: 'm1', accepted: true },
      currentBlock: 1000n,
    }).state;
    const after = applyEefiEscrowObservation({
      state: refunded,
      observation: { observationId: 'm2', accepted: true },
      currentBlock: 5n,
    });
    expect(after.reasonCodes).toContain('terminal');
    expect(after.releasedNowAtoms).toBe('0');
  });
});
