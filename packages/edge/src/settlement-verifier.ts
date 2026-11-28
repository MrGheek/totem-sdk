/**
 * edge/settlement-verifier.ts — bridge the Edge SettlementStatusPort to the
 * agent-policy reconciliation worker's SettlementAttemptVerifier.
 *
 * The reconciler (agent-policy) consumes a minimal `verify(attempt)` interface;
 * the Edge port exposes `getSettlementStatus({ settlementId, attemptId })`.
 * This adapts one to the other (unwrapping the EdgeOperationResult, failing on
 * a non-ok / missing projection).
 */

import type { SettlementAttemptVerifier } from '@totemsdk/agent-policy';
import type { SettlementStatusPort } from './ports.js';

export function settlementStatusPortVerifier(port: SettlementStatusPort): SettlementAttemptVerifier {
  return {
    async verify(attempt) {
      const result = await port.getSettlementStatus({
        settlementId: attempt.settlementId,
        attemptId: attempt.attemptId,
      });
      if (!result.ok || !result.data) {
        throw new Error(result.error ?? 'settlement status query failed');
      }
      return result.data;
    },
  };
}
