/**
 * The Omnia side of the reference app.
 *
 * Two layers:
 *
 * 1. `reserveSettlement` / `commitSettlement` / `releaseSettlement` — the
 *    wallet-side policy lifecycle. Reserving before the order is broadcast
 *    makes the spend visible to concurrent proposals; committing after the
 *    broadcast acknowledges it; a failed broadcast releases it.
 *
 * 2. `settleWithOmnia` — the real handoff. `@totemsdk/omnia`'s `executeIntent`
 *    takes an `OmniaChannel`, a `PaymentIntent`, and the *same* `AgentPolicy`
 *    object used above. The demo stops at the seam by default because a real
 *    channel needs funded on-chain state; pass `--live-channel` with a channel
 *    module to run it end to end.
 */

import { executeIntent } from '@totemsdk/omnia';

export async function reserveSettlement(policy, proposal) {
  return policy.reserve(proposal);
}

export async function commitSettlement(policy, proposal) {
  await policy.commit(proposal.id);
}

export async function releaseSettlement(policy, proposal) {
  await policy.release(proposal.id);
}

export async function settleWithOmnia({ channel, intent, policy, leaseProvider, signer, options }) {
  if (!channel) {
    throw new Error('settleWithOmnia requires a funded OmniaChannel');
  }
  return executeIntent(channel, intent, policy, leaseProvider, signer, options);
}

export function policyLine(decision) {
  return `${decision.outcome}: ${decision.reason ?? '(no reason)'}`;
}
