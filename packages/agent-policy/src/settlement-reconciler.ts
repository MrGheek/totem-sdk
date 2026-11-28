/**
 * agent-policy/settlement-reconciler.ts — RFC-083 Phase C durable reconciler.
 *
 * Orchestrates the pure reconciliation logic against a durable attempt store
 * and a rail verifier:
 *   load attempts → verify each with the rail → decide → CAS-persist → freeze
 *   on conflict.
 *
 * The verifier is a rail adapter's view (L1/L2). Its failure is NOT treated as
 * proof of non-execution — an unobservable attempt stays in flight.
 */

import type { SettlementAttemptV1 } from './settlement-reconcile.js';
import { reconcileSettlementAttempt, isDischarged } from './settlement-reconcile.js';
import type {
  SettlementAttemptStatus,
  SettlementStatusProjection,
} from './settlement-evidence.js';
import type { SettlementAttemptStore } from './settlement-attempt-store.js';

/** Rail-specific status verifier (L1/L2 adapter). */
export interface SettlementAttemptVerifier {
  verify(attempt: SettlementAttemptV1): Promise<SettlementStatusProjection>;
}

export interface ReconcileOutcome {
  attemptId: string;
  from: SettlementAttemptStatus;
  to: SettlementAttemptStatus;
  /** Whether the decided transition was persisted (false = no change / CAS lost / error). */
  persisted: boolean;
  reasonCodes: string[];
}

export interface SettlementReconcileReport {
  settlementId: string;
  outcomes: ReconcileOutcome[];
  /** Number of attempts still carrying a verified discharge after reconciliation. */
  discharges: number;
  /** True if a second discharge was found and the settlement was frozen as disputed. */
  frozen: boolean;
}

export interface SettlementReconciler {
  /** Idempotently register a new attempt (the durable claim). */
  register(attempt: SettlementAttemptV1): Promise<{ created: boolean }>;
  /** Reconcile every attempt of one settlement against the rail verifier. */
  reconcile(settlementId: string): Promise<SettlementReconcileReport>;
}

/** Statuses with no further rail observation (terminal non-discharge). */
const TERMINAL_NO_OBSERVATION: ReadonlySet<SettlementAttemptStatus> = new Set([
  'refunded',
  'failed-definitive',
]);

export function createSettlementReconciler(options: {
  store: SettlementAttemptStore;
  verifier: SettlementAttemptVerifier;
}): SettlementReconciler {
  const { store, verifier } = options;

  return {
    async register(attempt) {
      return store.create(attempt);
    },

    async reconcile(settlementId) {
      const attempts = await store.list(settlementId);
      const outcomes: ReconcileOutcome[] = [];
      const current: SettlementAttemptV1[] = [];

      for (const attempt of attempts) {
        if (TERMINAL_NO_OBSERVATION.has(attempt.status)) {
          current.push(attempt);
          outcomes.push({ attemptId: attempt.attemptId, from: attempt.status, to: attempt.status, persisted: false, reasonCodes: [] });
          continue;
        }

        let projection: SettlementStatusProjection;
        try {
          projection = await verifier.verify(attempt);
        } catch {
          // An unobservable attempt is NOT proof of non-execution — keep it in flight.
          current.push(attempt);
          outcomes.push({ attemptId: attempt.attemptId, from: attempt.status, to: attempt.status, persisted: false, reasonCodes: ['verifier-error'] });
          continue;
        }

        const decision = reconcileSettlementAttempt({ attempt, projection, instruction: attempt.instruction });
        let persisted = false;
        if (decision.status !== attempt.status) {
          const res = await store.updateStatus({
            settlementId,
            attemptId: attempt.attemptId,
            expectedStatus: attempt.status,
            nextStatus: decision.status,
          });
          persisted = res.updated;
        }
        const settled: SettlementAttemptV1 = { ...attempt, status: decision.status };
        current.push(settled);
        outcomes.push({ attemptId: attempt.attemptId, from: attempt.status, to: decision.status, persisted, reasonCodes: decision.reasonCodes });
      }

      let discharges = current.filter(isDischarged).length;
      let frozen = false;

      // Two discharges of one settlement is a conflict — freeze them as disputed.
      if (discharges > 1) {
        frozen = true;
        for (const attempt of current) {
          if (!isDischarged(attempt)) continue;
          const res = await store.updateStatus({
            settlementId,
            attemptId: attempt.attemptId,
            expectedStatus: attempt.status,
            nextStatus: 'disputed',
          });
          if (res.updated) {
            attempt.status = 'disputed';
            const outcome = outcomes.find((o) => o.attemptId === attempt.attemptId);
            if (outcome) {
              outcome.to = 'disputed';
              outcome.persisted = true;
              outcome.reasonCodes.push('second-discharge');
            }
          }
        }
        discharges = current.filter(isDischarged).length;
      }

      return { settlementId, outcomes, discharges, frozen };
    },
  };
}
