/**
 * Integritas adapter over the existing @totemsdk/proof-integritas provider.
 * The hosted provider stamps a hash; this adapter maps it to AnchorProvider.
 */

import type { ProofProvider } from '@totemsdk/proof';
import {
  DEFAULT_FINALITY,
  type AnchorCheck,
  type AnchorIntent,
  type AnchorProvider,
  type AnchorRecord,
  type AnchorSubmission,
  type AnchorVerification,
  type FinalityPolicy,
} from '../types.js';

export interface IntegritasAnchorConfig {
  provider: ProofProvider;
  explorerUrl?: string;
}

function txIdOf(result: { ok: boolean; data?: unknown; error?: string }): string {
  const data = (result.data ?? {}) as Record<string, unknown>;
  const anchorRef = (data['anchorRef'] ?? {}) as Record<string, unknown>;
  const txId = anchorRef['txId'] ?? data['txId'] ?? data['txid'];
  if (!result.ok || typeof txId !== 'string' || !txId) {
    throw new Error(result.error ?? 'Integritas did not return a tx id');
  }
  return txId;
}

export function createIntegritasAnchorProvider(config: IntegritasAnchorConfig): AnchorProvider {
  if (!config.provider.stampHash) {
    throw new Error('Integritas provider does not support stampHash');
  }
  return {
    id: 'integritas',
    capabilities: { submit: true, check: Boolean(config.provider.checkHash), verify: Boolean(config.provider.verifyHash), batch: false, native: false },

    async submit(intent: AnchorIntent): Promise<AnchorSubmission> {
      const result = await config.provider.stampHash!({ hash: intent.commitment });
      const txId = txIdOf(result);
      return {
        txId,
        submittedAt: Date.now(),
        ...(config.explorerUrl ? { explorerUrl: config.explorerUrl.replace('{txId}', txId) } : {}),
        anchorRef: {
          provider: 'integritas',
          hash: intent.commitment,
          txId,
        },
      };
    },

    async check(record: AnchorRecord, finality: FinalityPolicy = DEFAULT_FINALITY): Promise<AnchorCheck> {
      if (!record.txId || !config.provider.verifyHash) {
        return { status: 'pending', txId: record.txId };
      }
      const result = await config.provider.verifyHash({ hash: record.commitment });
      if (!result.valid) return { status: 'pending', txId: record.txId };
      const data = (result as { data?: Record<string, unknown> }).data ?? {};
      const txId = String(data['txId'] ?? record.txId);
      const reported = Number(data['confirmations']);
      return {
        status: 'confirmed',
        txId,
        ...(Number.isFinite(reported) ? { confirmations: reported } : {}),
        confirmedAt: Number(data['timestamp'] ?? Date.now()),
        ...(config.explorerUrl ? { explorerUrl: config.explorerUrl.replace('{txId}', txId) } : {}),
      };
    },

    async verify(record: AnchorRecord): Promise<AnchorVerification> {
      if (!config.provider.verifyHash) {
        return { valid: false, status: record.status, provider: 'integritas', commitmentMatches: false, reason: 'provider cannot verify hashes' };
      }
      const result = await config.provider.verifyHash({ hash: record.commitment });
      return {
        valid: result.valid && record.status === 'confirmed',
        status: record.status,
        provider: 'integritas',
        commitmentMatches: result.valid,
        ...(record.txId ? { txId: record.txId } : {}),
        ...(result.valid ? {} : { reason: result.reason ?? 'hash not verified' }),
      };
    },

    async checkIntent(intent: AnchorIntent): Promise<AnchorCheck | null> {
      if (!config.provider.checkHash) return null;
      const result = await config.provider.checkHash({ hash: intent.commitment });
      if (!result.ok) return null;
      const data = (result.data ?? {}) as Record<string, unknown>;
      const txId = data['txId'] ?? data['txid'];
      return typeof txId === 'string'
        ? { status: 'pending', txId }
        : { status: 'pending' };
    },
  };
}
