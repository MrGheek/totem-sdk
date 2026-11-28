/**
 * RFC-083 reconciliation decision logic tests.
 *
 * Encodes the Phase B/C acceptance vectors: exact-discharge verification,
 * ambiguous projections never release, invalid transitions fail closed, and
 * at most one discharge per settlement.
 */

import {
  reconcileSettlementAttempt,
  assertSingleDischarge,
  isDischarged,
  isInFlight,
  isSettlementAttemptTransitionAllowed,
  RECONCILE_REASON,
} from '../../../../../packages/agent-policy/src/settlement-reconcile.js';
import type {
  SettlementAttemptV1,
  SettlementInstructionContextV1,
} from '../../../../../packages/agent-policy/src/settlement-reconcile.js';
import type { SettlementStatusProjection } from '../../../../../packages/agent-policy/src/settlement-evidence.js';

const INSTRUCTION: SettlementInstructionContextV1 = {
  settlementId: 'settle-1',
  obligationId: 'ob-1',
  amountAtoms: '100',
  beneficiaryId: 'ben-1',
};

function attempt(overrides: Partial<SettlementAttemptV1> = {}): SettlementAttemptV1 {
  return {
    attemptId: 'attempt-1',
    settlementId: 'settle-1',
    obligationId: 'ob-1',
    status: 'pending',
    ordinal: 0,
    instruction: INSTRUCTION,
    ...overrides,
  };
}

function projection(overrides: Partial<SettlementStatusProjection> = {}): SettlementStatusProjection {
  return {
    status: 'confirmed-onchain',
    verifiedAmountAtoms: '100',
    beneficiary: 'ben-1',
    backingRef: 'backing-1',
    reasonCodes: [],
    ...overrides,
  };
}

describe('isSettlementAttemptTransitionAllowed', () => {
  it('allows declared transitions and idempotent re-observation', () => {
    expect(isSettlementAttemptTransitionAllowed('pending', 'confirmed-onchain')).toBe(true);
    expect(isSettlementAttemptTransitionAllowed('confirmed-onchain', 'confirmed-onchain')).toBe(true);
    expect(isSettlementAttemptTransitionAllowed('confirmed-onchain', 'reorged')).toBe(true);
  });

  it('rejects undeclared / backward transitions', () => {
    expect(isSettlementAttemptTransitionAllowed('confirmed-onchain', 'pending')).toBe(false);
    expect(isSettlementAttemptTransitionAllowed('refunded', 'confirmed-onchain')).toBe(false);
    expect(isSettlementAttemptTransitionAllowed('reserved', 'confirmed-onchain')).toBe(false);
  });
});

describe('reconcileSettlementAttempt', () => {
  it('accepts an exact-matching confirmed discharge', () => {
    const d = reconcileSettlementAttempt({ attempt: attempt(), projection: projection(), instruction: INSTRUCTION });
    expect(d).toEqual({ status: 'confirmed-onchain', reasonCodes: [] });
  });

  it('accepts an exact-matching off-chain verified discharge', () => {
    const d = reconcileSettlementAttempt({
      attempt: attempt(),
      projection: projection({ status: 'verified-offchain' }),
      instruction: INSTRUCTION,
    });
    expect(d.status).toBe('verified-offchain');
  });

  it('freezes an amount-mismatched discharge as disputed', () => {
    const d = reconcileSettlementAttempt({
      attempt: attempt(),
      projection: projection({ verifiedAmountAtoms: '99' }),
      instruction: INSTRUCTION,
    });
    expect(d.status).toBe('disputed');
    expect(d.reasonCodes).toContain(RECONCILE_REASON.amountMismatch);
  });

  it('freezes a wrong-beneficiary discharge as disputed', () => {
    const d = reconcileSettlementAttempt({
      attempt: attempt(),
      projection: projection({ beneficiary: 'someone-else' }),
      instruction: INSTRUCTION,
    });
    expect(d.status).toBe('disputed');
    expect(d.reasonCodes).toContain(RECONCILE_REASON.beneficiaryMismatch);
  });

  it('never releases an ambiguous (unknown) projection', () => {
    const d = reconcileSettlementAttempt({
      attempt: attempt({ status: 'executing' }),
      projection: projection({ status: 'unknown', verifiedAmountAtoms: '0' }),
      instruction: INSTRUCTION,
    });
    expect(d.status).toBe('unknown');
    expect(isInFlight(attempt({ status: d.status }))).toBe(true);
  });

  it('fails closed on an invalid transition (keeps current status)', () => {
    const d = reconcileSettlementAttempt({
      attempt: attempt({ status: 'refunded' }),
      projection: projection({ status: 'confirmed-onchain' }),
      instruction: INSTRUCTION,
    });
    expect(d.status).toBe('refunded');
    expect(d.reasonCodes).toContain(RECONCILE_REASON.invalidTransition);
  });

  it('records a reorg of an on-chain settlement', () => {
    const d = reconcileSettlementAttempt({
      attempt: attempt({ status: 'confirmed-onchain' }),
      projection: projection({ status: 'reorged', verifiedAmountAtoms: '0' }),
      instruction: INSTRUCTION,
    });
    expect(d.status).toBe('reorged');
  });
});

describe('assertSingleDischarge', () => {
  it('accepts zero or one discharge', () => {
    expect(() => assertSingleDischarge([])).not.toThrow();
    expect(() => assertSingleDischarge([attempt({ status: 'confirmed-onchain' })])).not.toThrow();
  });

  it('rejects two discharges of the same settlement', () => {
    expect(() => assertSingleDischarge([
      attempt({ attemptId: 'a1', status: 'confirmed-onchain' }),
      attempt({ attemptId: 'a2', status: 'verified-offchain' }),
    ])).toThrow(/at most one/);
  });
});

describe('isDischarged / isInFlight', () => {
  it('classifies terminal vs in-flight attempts', () => {
    expect(isDischarged(attempt({ status: 'confirmed-onchain' }))).toBe(true);
    expect(isInFlight(attempt({ status: 'unknown' }))).toBe(true);
    expect(isInFlight(attempt({ status: 'refunded' }))).toBe(false);
  });
});
