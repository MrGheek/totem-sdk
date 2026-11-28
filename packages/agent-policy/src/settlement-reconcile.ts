/**
 * agent-policy/settlement-reconcile.ts — RFC-083 reconciliation decision logic.
 *
 * Pure decision functions that map (current attempt status, verifier
 * projection) to the next status. They enforce:
 *  - the RFC-083 §2 status state machine (only declared transitions);
 *  - exact discharge verification (amount + beneficiary) — a mismatch freezes
 *    the attempt as `disputed`, never a silent release;
 *  - at most one discharge per settlement (no double discharge);
 *  - non-terminal / ambiguous projections never release a reservation.
 *
 * The rail-specific VERIFIER lives in an adapter and returns a
 * SettlementStatusProjection (already checked against the rail's authoritative
 * state). This module is the rail-agnostic decision layer on top of it.
 */

import type {
  SettlementAttemptStatus,
  SettlementStatusProjection,
} from './settlement-evidence.js';

/** The allowed status transitions (RFC-083 §2). Terminal states have none. */
const TRANSITIONS: Record<SettlementAttemptStatus, readonly SettlementAttemptStatus[]> = {
  reserved: ['executing'],
  executing: ['pending', 'unknown', 'failed-definitive', 'disputed'],
  pending: ['verified-offchain', 'confirmed-onchain', 'refunded', 'failed-definitive', 'unknown', 'disputed'],
  unknown: ['verified-offchain', 'confirmed-onchain', 'refunded', 'failed-definitive', 'disputed'],
  'verified-offchain': ['confirmed-onchain', 'disputed', 'reorged'],
  'confirmed-onchain': ['disputed', 'reorged'],
  refunded: [],
  'failed-definitive': [],
  disputed: ['verified-offchain', 'confirmed-onchain', 'refunded', 'failed-definitive'],
  reorged: ['verified-offchain', 'confirmed-onchain', 'refunded', 'disputed'],
};

/** Statuses that represent a verified discharge of the obligation. */
const DISCHARGE: ReadonlySet<SettlementAttemptStatus> = new Set([
  'verified-offchain',
  'confirmed-onchain',
]);

export function isSettlementAttemptTransitionAllowed(
  from: SettlementAttemptStatus,
  to: SettlementAttemptStatus,
): boolean {
  if (from === to) return true; // idempotent re-observation
  return TRANSITIONS[from]?.includes(to) ?? false;
}

/** The original instruction context the attempt is settling. */
export interface SettlementInstructionContextV1 {
  settlementId: string;
  obligationId: string;
  amountAtoms: string;
  beneficiaryId: string;
}

/** A durable attempt record for one settlement attempt. */
export interface SettlementAttemptV1 {
  attemptId: string;
  settlementId: string;
  obligationId: string;
  status: SettlementAttemptStatus;
  /** Ordinal of this attempt within the settlement (feeds the stable attempt id). */
  ordinal: number;
  /** The authorised instruction this attempt settles (for discharge verification). */
  instruction: SettlementInstructionContextV1;
}

/** The decision from reconciling one projection against the current attempt. */
export interface ReconcileDecision {
  /** The next status to persist (may equal the current status = no change). */
  status: SettlementAttemptStatus;
  /** Human/machine-readable reasons (empty for a clean accept). */
  reasonCodes: string[];
}

export const RECONCILE_REASON = {
  amountMismatch: 'amount-mismatch',
  beneficiaryMismatch: 'beneficiary-mismatch',
  invalidTransition: 'invalid-transition',
  secondDischarge: 'second-discharge',
} as const;

/**
 * Decide the next status for one attempt given a verifier projection.
 *
 * - A verified discharge whose amount/beneficiary disagree with the instruction
 *   is frozen as `disputed` (the verifier is signalling a receipt that does not
 *   match what was authorised — never trust it).
 * - Only declared state-machine transitions are applied; an undeclared
 *   transition leaves the attempt at its current status (fail-closed, no release).
 * - Ambiguous (`unknown`) / non-terminal projections never produce a terminal
 *   status on their own.
 */
export function reconcileSettlementAttempt(params: {
  attempt: SettlementAttemptV1;
  projection: SettlementStatusProjection;
  instruction: SettlementInstructionContextV1;
}): ReconcileDecision {
  const { attempt, projection, instruction } = params;
  const next = projection.status;

  if (next === 'verified-offchain' || next === 'confirmed-onchain') {
    // A discharge claim must match the authorised instruction exactly.
    const reasons: string[] = [];
    if (projection.verifiedAmountAtoms !== instruction.amountAtoms) {
      reasons.push(RECONCILE_REASON.amountMismatch);
    }
    if (projection.beneficiary !== instruction.beneficiaryId) {
      reasons.push(RECONCILE_REASON.beneficiaryMismatch);
    }
    if (reasons.length > 0) {
      // Freeze: a mismatched discharge is a dispute, not a settlement.
      return {
        status: isSettlementAttemptTransitionAllowed(attempt.status, 'disputed') ? 'disputed' : attempt.status,
        reasonCodes: reasons,
      };
    }
  }

  if (!isSettlementAttemptTransitionAllowed(attempt.status, next)) {
    // Fail closed: keep the current status; do not release or advance.
    return { status: attempt.status, reasonCodes: [RECONCILE_REASON.invalidTransition] };
  }

  return { status: next, reasonCodes: [] };
}

/**
 * Enforce at most one discharge across all attempts of a settlement (RFC-083
 * §2). Partial independent discharges are a future, explicitly-authorised
 * extension; v1 forbids more than one discharge per obligation.
 */
export function assertSingleDischarge(attempts: readonly SettlementAttemptV1[]): void {
  const discharges = attempts.filter((a) => DISCHARGE.has(a.status));
  if (discharges.length > 1) {
    const ids = discharges.map((a) => a.attemptId).join(', ');
    throw new Error(
      `settlement ${attempts[0]?.settlementId ?? '?'} has ${discharges.length} discharges (${ids}); at most one is permitted`,
    );
  }
}

/** True when the attempt carries a verified discharge. */
export function isDischarged(attempt: SettlementAttemptV1): boolean {
  return DISCHARGE.has(attempt.status);
}

/**
 * True when an attempt must be treated as still-in-flight (the reservation
 * stays held): any non-terminal, non-refunded status.
 */
export function isInFlight(attempt: SettlementAttemptV1): boolean {
  return !DISCHARGE.has(attempt.status) && attempt.status !== 'refunded' && attempt.status !== 'failed-definitive';
}
