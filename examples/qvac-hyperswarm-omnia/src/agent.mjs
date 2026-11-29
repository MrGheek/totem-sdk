/**
 * The QVAC side of the reference app: an agent drafts a payment intent, and a
 * `ComposablePolicy` from @totemsdk/agent-policy decides whether it may settle.
 *
 * The same `AgentPolicy` object is what @totemsdk/omnia's `executeIntent()`
 * consumes — the policy gate here is the Omnia settlement gate, not a demo
 * imitation. See settlement.mjs for the handoff.
 */

import { createQvacIntelligenceProvider } from '@totemsdk/qvac';
import {
  AmountCapPolicy,
  ComposablePolicy,
  RecipientAllowlistPolicy,
} from '@totemsdk/agent-policy';

export const DEFAULT_RECIPIENT = 'MxDEMO0000000000000000000000000000000000000000000000000000000000';

/** Deterministic runtime used when `--live-qvac` is not set. */
export function createScriptedRuntime() {
  return {
    id: 'scripted-qvac',
    version: '0.0.0-demo',
    completion: async (params) => {
      const prompt = String(params.prompt ?? '');
      // The "agent" answers with a JSON intent; the over-cap prompt is used to
      // prove the policy gate rejects it.
      if (prompt.includes('OVER_CAP')) {
        return {
          text: JSON.stringify({
            type: 'payment',
            amount: '250000',
            tokenId: '0x00',
            recipient: DEFAULT_RECIPIENT,
            reason: 'demo: intentionally over the per-transaction cap',
          }),
        };
      }
      return {
        text:
          '```json\n' +
          JSON.stringify({
            type: 'payment',
            amount: '2500',
            tokenId: '0x00',
            recipient: DEFAULT_RECIPIENT,
            reason: 'demo: two coffees at the market stall',
          }) +
          '\n```',
      };
    },
  };
}

/** Load the real native runtime when the host has it installed. */
export async function createLiveQvacRuntime() {
  const sdk = await import('@qvac/sdk');
  return { sdk, identity: { kind: 'native', name: '@qvac/sdk', version: sdk.version ?? 'unknown' } };
}

export function createProvider(runtime) {
  return createQvacIntelligenceProvider({
    sdk: runtime.sdk ?? runtime,
    defaultTimeoutMs: 30_000,
  });
}

/**
 * Ask the agent for a payment intent. Anything the model returns is treated as
 * untrusted input: a malformed reply falls back to a bounded default rather
 * than reaching the wallet.
 */
export async function draftIntent(provider, { prompt, requestId }) {
  const result = await provider.invoke({
    domain: 'llm',
    op: 'completion',
    params: { prompt },
    requestId,
  });
  if (result.ok !== true) {
    throw new Error(`agent completion failed: ${result.code ?? 'unknown'} ${result.message ?? ''}`.trim());
  }
  const text = extractText(result.data);
  const parsed = parseIntent(text);
  if (parsed === undefined) {
    return {
      type: 'payment',
      amount: '0',
      tokenId: '0x00',
      recipient: DEFAULT_RECIPIENT,
      reason: 'agent reply was not a valid intent; defaulted to a zero-value no-op',
    };
  }
  return parsed;
}

/** Per-transaction + per-day caps and a recipient allowlist. */
export function buildPolicy({ perTx = '10000', perDay = '50000', allowedRecipients = [DEFAULT_RECIPIENT] } = {}) {
  return new ComposablePolicy([
    new AmountCapPolicy({ perTx, perDay }),
    new RecipientAllowlistPolicy(allowedRecipients),
  ]);
}

export function buildProposal({ principal, intent, agentId = 'qvac-market-agent-v1' }) {
  return {
    id: `proposal-${principal.slice(0, 12)}-${Date.now()}`,
    agentId,
    // Only the wallet layer may populate `principal` after authenticating the
    // signer; an agent must never set it itself.
    principal,
    intent,
    explanation: intent.reason ?? 'agent-drafted payment intent',
    confidence: 0.9,
    createdAt: Date.now(),
  };
}

function extractText(data) {
  if (typeof data === 'string') return data;
  if (data && typeof data === 'object' && typeof data.text === 'string') return data.text;
  return '';
}

function parseIntent(text) {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = (fenced ? fenced[1] : text).trim();
  if (!body) return undefined;
  try {
    const value = JSON.parse(body);
    if (!value || typeof value !== 'object') return undefined;
    if (typeof value.type !== 'string' || typeof value.amount !== 'string') return undefined;
    return value;
  } catch {
    return undefined;
  }
}
