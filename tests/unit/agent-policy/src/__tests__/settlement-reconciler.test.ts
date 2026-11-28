/**
 * RFC-083 Phase C durable reconciler tests.
 *
 * Uses the in-memory attempt store + an injectable rail verifier to exercise:
 * clean discharge, ambiguous never releases, verifier failure keeps in-flight,
 * and second-discharge freeze.
 */

import { createSettlementReconciler } from '../../../../../packages/agent-policy/src/settlement-reconciler.js';
import { MemorySettlementAttemptStore } from '../../../../../packages/agent-policy/src/settlement-attempt-store.js';
import type {
  SettlementAttemptVerifier,
} from '../../../../../packages/agent-policy/src/settlement-reconciler.js';
import type { SettlementAttemptV1 } from '../../../../../packages/agent-policy/src/settlement-reconcile.js';
import type { SettlementStatusProjection } from '../../../../../packages/agent-policy/src/settlement-evidence.js';

const INSTRUCTION = { settlementId: 'settle-1', obligationId: 'ob-1', amountAtoms: '100', beneficiaryId: 'ben-1' };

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

function verifierReturning(map: Record<string, SettlementStatusProjection>): SettlementAttemptVerifier {
  return { async verify(a) { const p = map[a.attemptId]; if (!p) throw new Error('no projection'); return p; } };
}

describe('createSettlementReconciler', () => {
  it('registers a new attempt idempotently', async () => {
    const store = new MemorySettlementAttemptStore();
    const r = createSettlementReconciler({ store, verifier: verifierReturning({}) });
    expect(await r.register(attempt())).toEqual({ created: true });
    expect(await r.register(attempt())).toEqual({ created: false });
  });

  it('reconciles a clean confirmed discharge and persists it', async () => {
    const store = new MemorySettlementAttemptStore();
    const r = createSettlementReconciler({ store, verifier: verifierReturning({ 'attempt-1': projection() }) });
    await r.register(attempt());
    const report = await r.reconcile('settle-1');
    expect(report.discharges).toBe(1);
    expect(report.frozen).toBe(false);
    expect(report.outcomes[0]).toMatchObject({ from: 'pending', to: 'confirmed-onchain', persisted: true });
    expect((await store.get('settle-1', 'attempt-1'))?.status).toBe('confirmed-onchain');
  });

  it('keeps an ambiguous attempt in flight (never releases)', async () => {
    const store = new MemorySettlementAttemptStore();
    const r = createSettlementReconciler({
      store,
      verifier: verifierReturning({ 'attempt-1': projection({ status: 'unknown', verifiedAmountAtoms: '0' }) }),
    });
    await r.register(attempt());
    const report = await r.reconcile('settle-1');
    expect(report.discharges).toBe(0);
    expect((await store.get('settle-1', 'attempt-1'))?.status).toBe('unknown');
  });

  it('keeps the attempt in flight when the verifier errors (no false non-execution)', async () => {
    const store = new MemorySettlementAttemptStore();
    const r = createSettlementReconciler({ store, verifier: verifierReturning({}) }); // verify throws
    await r.register(attempt());
    const report = await r.reconcile('settle-1');
    expect(report.outcomes[0].reasonCodes).toContain('verifier-error');
    expect((await store.get('settle-1', 'attempt-1'))?.status).toBe('pending');
  });

  it('freezes the settlement when two attempts both discharge', async () => {
    const store = new MemorySettlementAttemptStore();
    const r = createSettlementReconciler({
      store,
      verifier: verifierReturning({
        'attempt-1': projection(),
        'attempt-2': projection({ backingRef: 'backing-2' }),
      }),
    });
    await r.register(attempt({ attemptId: 'attempt-1' }));
    await r.register(attempt({ attemptId: 'attempt-2', ordinal: 1 }));
    const report = await r.reconcile('settle-1');
    expect(report.frozen).toBe(true);
    expect(report.discharges).toBe(0); // both frozen to disputed
    expect((await store.get('settle-1', 'attempt-1'))?.status).toBe('disputed');
    expect((await store.get('settle-1', 'attempt-2'))?.status).toBe('disputed');
  });

  it('freezes a mismatched discharge as disputed', async () => {
    const store = new MemorySettlementAttemptStore();
    const r = createSettlementReconciler({
      store,
      verifier: verifierReturning({ 'attempt-1': projection({ verifiedAmountAtoms: '99' }) }),
    });
    await r.register(attempt());
    await r.reconcile('settle-1');
    expect((await store.get('settle-1', 'attempt-1'))?.status).toBe('disputed');
  });
});
