/**
 * Native Minima node anchor provider.
 *
 * Composition, not a parallel chain abstraction:
 *   tx-builder builds a funded state output
 *   chain-provider supplies coins/tip/transaction truth and submission
 *
 * The provider never signs proofs and never writes outside the declared
 * proof-anchor state band.
 */

import type { StateValue } from '@totemsdk/core/scripts';
import type { ChainStateProvider, ChainTransaction } from '@totemsdk/chain-provider';
import {
  buildFundedPayment,
  fromChainProvider,
  signAndSerialize,
  type TransactionSigner,
} from '@totemsdk/tx-builder';
import {
  DEFAULT_FINALITY,
  PROOF_ANCHOR_PORT,
  type AnchorCheck,
  type AnchorIntent,
  type AnchorProvider,
  type AnchorRecord,
  type AnchorSubmission,
  type AnchorVerification,
  type FinalityPolicy,
} from '../types.js';

export interface NativeNodeAnchorConfig {
  provider: ChainStateProvider;
  ownerAddresses: string[];
  ownerPublicKey: string;
  signer: TransactionSigner;
  /** Anchor output address; defaults to the first owner address. */
  anchorAddress?: string;
  amount?: string;
  feeAmount?: string;
  changeAddress?: string;
  port?: number;
  explorerUrl?: string;
  txIdPrefix?: string;
}

function stateMatches(output: ChainTransaction['outputs'][number], port: number, commitment: string): boolean {
  if (!Array.isArray(output.state)) return false;
  return output.state.some((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const candidate = entry as { port?: unknown; value?: unknown };
    return Number(candidate.port) === port && String(candidate.value).toLowerCase() === commitment.toLowerCase();
  });
}

export function createNativeNodeAnchorProvider(config: NativeNodeAnchorConfig): AnchorProvider {
  const port = config.port ?? PROOF_ANCHOR_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 255) {
    throw new Error(`native anchor port must be 0..255, got ${config.port}`);
  }
  const anchorAddress = config.anchorAddress ?? config.ownerAddresses[0];
  if (!anchorAddress) throw new Error('native anchor requires an anchor address or owner address');
  if (typeof config.provider.submitTransaction !== 'function') {
    throw new Error('native anchor requires a chain provider with submitTransaction');
  }

  return {
    id: 'minima-node',
    capabilities: { submit: true, check: true, verify: true, batch: false, native: true },

    async submit(intent: AnchorIntent): Promise<AnchorSubmission> {
      const funded = await buildFundedPayment({
        provider: fromChainProvider(config.provider as unknown as Parameters<typeof fromChainProvider>[0]),
        ownerAddresses: config.ownerAddresses,
        recipient: anchorAddress,
        amount: config.amount ?? '0.001',
        ownerPublicKey: config.ownerPublicKey,
        ...(config.changeAddress ? { changeAddress: config.changeAddress } : {}),
        ...(config.feeAmount ? { feeAmount: config.feeAmount } : {}),
        fetchProofs: true,
        recipientState: [
          { port: intent.port, value: intent.commitment, type: 'hex' } satisfies StateValue,
        ],
        storeState: true,
      });
      const txId = `${config.txIdPrefix ?? 'proof-anchor'}-${intent.anchorId.slice(0, 16)}-${Date.now()}`;
      const signed = await signAndSerialize(funded.buildParams, config.signer, txId);
      const submitted = await config.provider.submitTransaction!(signed.built.serialized, signed.witness, txId);
      if (!submitted.success || !submitted.txpowid) {
        throw new Error(submitted.message ?? 'native anchor submission failed');
      }
      return {
        txId: submitted.txpowid,
        submittedAt: Date.now(),
        ...(config.explorerUrl
          ? { explorerUrl: config.explorerUrl.replace('{txId}', submitted.txpowid) }
          : {}),
        anchorRef: {
          provider: 'minima-node',
          hash: intent.commitment,
          txId: submitted.txpowid,
          confirmedAt: undefined,
        },
      };
    },

    async check(record: AnchorRecord, finality: FinalityPolicy = DEFAULT_FINALITY): Promise<AnchorCheck> {
      if (!record.txId) return { status: 'pending' };
      if (!config.provider.getTransaction) {
        return { status: 'pending', error: { code: 'NO_TRANSACTION_LOOKUP', message: 'chain provider cannot read transactions' } };
      }
      const tx = await config.provider.getTransaction(record.txId);
      if (!tx) {
        return record.status === 'confirmed'
          ? { status: 'reorged', txId: record.txId, confirmations: 0 }
          : { status: 'pending', txId: record.txId };
      }
      const tip = await config.provider.getTip();
      const confirmations = tx.block ? Math.max(1, tip.block - tx.block + 1) : 0;
      if (confirmations >= finality.minConfirmations) {
        return {
          status: 'confirmed',
          txId: record.txId,
          block: tx.block,
          confirmations,
          confirmedAt: Date.now(),
          ...(config.explorerUrl ? { explorerUrl: config.explorerUrl.replace('{txId}', record.txId) } : {}),
        };
      }
      return {
        status: 'pending',
        txId: record.txId,
        ...(tx.block !== undefined ? { block: tx.block } : {}),
        confirmations,
      };
    },

    async verify(record: AnchorRecord): Promise<AnchorVerification> {
      if (!record.txId || !config.provider.getTransaction) {
        return {
          valid: false,
          status: record.status,
          provider: 'minima-node',
          commitmentMatches: false,
          reason: 'missing transaction id or transaction lookup',
        };
      }
      const tx = await config.provider.getTransaction(record.txId);
      if (!tx) {
        return {
          valid: false,
          status: record.status,
          provider: 'minima-node',
          commitmentMatches: false,
          txId: record.txId,
          reason: 'transaction not found',
        };
      }
      const commitmentMatches = tx.outputs.some((output) => stateMatches(output, record.port, record.commitment));
      return {
        valid: commitmentMatches && record.status === 'confirmed',
        status: record.status,
        provider: 'minima-node',
        commitmentMatches,
        txId: record.txId,
        ...(commitmentMatches ? {} : { reason: 'commitment not present in transaction state' }),
      };
    },

    async checkIntent(intent: AnchorIntent): Promise<AnchorCheck | null> {
      const coins = await config.provider.getCoins({
        state: { [intent.port]: intent.commitment },
        relevant: true,
      });
      if (coins.length === 0) return null;
      // A state coin proves the anchor output exists, but the generic
      // ChainStateProvider does not expose its creating tx id. Keep the record
      // ambiguous rather than fabricating a tx id.
      return { status: 'pending', error: { code: 'COIN_WITHOUT_TXID', message: 'anchor coin found but tx id is unavailable' } };
    },
  };
}
