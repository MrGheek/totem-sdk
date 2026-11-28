/**
 * agent-policy/settlement-attempt-store.ts — RFC-083 durable attempt store.
 *
 * A minimal, CAS-capable store for settlement attempts keyed by
 * `(settlementId, attemptId)`. The reconciliation worker reads attempts, asks a
 * rail verifier for their status, and persists transitions with optimistic
 * concurrency so a crash or a concurrent writer can never silently overwrite a
 * newer observation.
 *
 * `create` is insert-if-absent (the idempotent claim). `updateStatus` is a
 * compare-and-set on the current status (only applies if it still equals
 * `expectedStatus`).
 */

import type { SettlementAttemptV1 } from './settlement-reconcile.js';
import type { SettlementAttemptStatus } from './settlement-evidence.js';

export interface SettlementAttemptStore {
  /** Load one attempt by (settlementId, attemptId), or null. */
  get(settlementId: string, attemptId: string): Promise<SettlementAttemptV1 | null>;
  /** Load every attempt recorded for a settlement. */
  list(settlementId: string): Promise<SettlementAttemptV1[]>;
  /** Atomically insert the attempt iff no attempt with its id exists. */
  create(attempt: SettlementAttemptV1): Promise<{ created: boolean }>;
  /**
   * Optimistically transition an attempt's status: applies iff the stored
   * current status equals `expectedStatus`. Returns `{updated:false}` on a
   * concurrent change (the caller re-reads and retries).
   */
  updateStatus(params: {
    settlementId: string;
    attemptId: string;
    expectedStatus: SettlementAttemptStatus;
    nextStatus: SettlementAttemptStatus;
  }): Promise<{ updated: boolean }>;
}

/**
 * In-memory attempt store — for dev, tests and single-process deployments.
 * Volatile: no cross-process or crash durability.
 */
export class MemorySettlementAttemptStore implements SettlementAttemptStore {
  private readonly bySettlement = new Map<string, Map<string, SettlementAttemptV1>>();

  private bucket(settlementId: string): Map<string, SettlementAttemptV1> {
    let bucket = this.bySettlement.get(settlementId);
    if (!bucket) {
      bucket = new Map();
      this.bySettlement.set(settlementId, bucket);
    }
    return bucket;
  }

  async get(settlementId: string, attemptId: string): Promise<SettlementAttemptV1 | null> {
    return this.bucket(settlementId).get(attemptId) ?? null;
  }

  async list(settlementId: string): Promise<SettlementAttemptV1[]> {
    return [...this.bucket(settlementId).values()];
  }

  async create(attempt: SettlementAttemptV1): Promise<{ created: boolean }> {
    const bucket = this.bucket(attempt.settlementId);
    if (bucket.has(attempt.attemptId)) return { created: false };
    bucket.set(attempt.attemptId, attempt);
    return { created: true };
  }

  async updateStatus(params: {
    settlementId: string;
    attemptId: string;
    expectedStatus: SettlementAttemptStatus;
    nextStatus: SettlementAttemptStatus;
  }): Promise<{ updated: boolean }> {
    const bucket = this.bucket(params.settlementId);
    const current = bucket.get(params.attemptId);
    if (!current || current.status !== params.expectedStatus) return { updated: false };
    bucket.set(params.attemptId, { ...current, status: params.nextStatus });
    return { updated: true };
  }
}
