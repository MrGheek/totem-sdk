import { buildScriptProof, bytesToHex, hexToBytes } from '@totemsdk/core';
import type { ChainStateProvider } from '@totemsdk/chain-provider';
import type { WotsLeaseProvider } from '@totemsdk/wots-lease';
import type { ChannelOpeningPlan } from './channel.js';
import type { ChannelSigner, OmniaTxDraft } from './types.js';
import { serializeOmniaWitness } from './witness.js';
import { computeOmniaTxDigest, omniaDraftToCanonicalMinimaBytes, toRawMinima } from './transactions.js';
import { resolveChannelProgram } from './program.js';
import { scriptAddress } from './script.js';

export interface FundingWitnessBuilderInput {
  plan: ChannelOpeningPlan;
  fundingCoinId: string;
  tokenId?: string;
  localAmount: bigint;
  remoteAmount: bigint;
}

/**
 * Wallet-side port that assembles the signed funding witness for a channel open.
 *
 * The dApp supplies the funding coin id and channel terms. The wallet owns the
 * coin, so only the wallet can build the funding witness. A dApp or provider
 * MUST NOT be able to substitute a witness for a different coin or amount.
 */
export interface FundingWitnessBuilder {
  build(input: FundingWitnessBuilderInput): Promise<{ fundingWitnessBytes: Uint8Array }>;
}

export interface FundingProofProvider {
  /**
   * Serialized Minima CoinProof bytes for the funding input. `leaseToken` is
   * supplied when the wallet leases the funding slot from a remote lease
   * service (for example Axia `/v1/wots-hardened/coinproofs`).
   */
  getCoinProof(coinId: string, leaseToken?: string): Promise<Uint8Array>;
  /** KISSVM script whose hash is the funding coin's address. */
  getFundingScript(coinId: string): Promise<string>;
}

export interface WalletFundingWitnessBuilderOptions {
  signer: ChannelSigner;
  leaseProvider: WotsLeaseProvider;
  proofs: FundingProofProvider;
  /** Lease purpose label. Default: `channel-funding`. */
  purpose?: string;
}

function normalizeHex(value: string): string {
  return String(value).replace(/^0x/i, '').toLowerCase();
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * R2-WIT-2: recompute the channel script from the channel's own terms.
 *
 * The old builder compared `plan.fundingDigest` with the digest of
 * `plan.fundingDraft` — both fields of the same dApp-supplied object — so the
 * check proved nothing, and it was skipped entirely when `fundingDraft` was
 * absent. A dApp could hand the wallet a plan whose funding transaction paid an
 * arbitrary address. The wallet can rebuild the script from the participants,
 * contest delay and channel id it is being asked to fund; the address it signs
 * for must be that script's address.
 */
function assertPlanScriptMatchesChannelTerms(plan: ChannelOpeningPlan, signerDigest: string): void {
  const { channel } = plan;
  if (channel.parties.length !== 2) {
    throw new Error('funding plan must contain exactly two channel participants');
  }
  if (!channel.parties.some((party) => normalizeHex(party.publicKeyDigest) === normalizeHex(signerDigest))) {
    throw new Error('funding plan channel does not include this wallet as a participant');
  }
  const program = resolveChannelProgram({ id: channel.programId, version: channel.programVersion });
  let expectedScripts: string[];
  try {
    expectedScripts = [
      program.buildScript(channel.parties, {
        contestDelayBlocks: channel.contestDelayBlocks,
        domainId: channel.channelId,
      }),
      // A legacy v1 channel has no domain pin; the address check below still has
      // to be the script address the plan claims.
      program.buildScript(channel.parties, { contestDelayBlocks: channel.contestDelayBlocks }),
    ];
  } catch (error) {
    throw new Error(
      `funding plan channel terms cannot be rebuilt: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!plan.fundingScript) throw new Error('funding plan has no channel script');
  const address = scriptAddress(plan.fundingScript);
  const expected = expectedScripts.map((script) => scriptAddress(script));
  if (!expected.includes(address)) {
    throw new Error('funding plan address does not derive from the channel terms');
  }
  if (normalizeHex(address) !== normalizeHex(plan.fundingAddress)) {
    throw new Error('funding plan fundingAddress does not match its funding script');
  }
}

/**
 * R2-WIT-2: the draft the wallet signs must be the channel funding it was
 * promised: one input (the wallet's coin), one channel output for the channel
 * total, and change only back to the funding coin's own address.
 */
function assertFundingDraftShape(plan: ChannelOpeningPlan): OmniaTxDraft {
  const draft = plan.fundingDraft;
  if (!draft) throw new Error('funding plan has no funding draft to sign');
  if (draft.type !== 'funding') throw new Error(`funding plan draft is a '${draft.type}' transaction`);
  if (draft.inputs.length !== 1) {
    throw new Error(`funding draft must spend exactly one coin, got ${draft.inputs.length}`);
  }
  const input = draft.inputs[0];
  if (normalizeHex(input.coinId) !== normalizeHex(plan.inputCoinId)) {
    throw new Error('funding draft does not spend the wallet funding coin');
  }
  const { channel } = plan;
  const expectedTotal = toRawMinima(channel.totalValue, channel.tokenScale ?? 0);
  const tokenId = channel.tokenId ?? '0x00';
  const channelOutputs = draft.outputs.filter(
    (output) => normalizeHex(output.address) === normalizeHex(plan.fundingAddress),
  );
  if (channelOutputs.length !== 1) {
    throw new Error('funding draft must create exactly one channel output');
  }
  const channelOutput = channelOutputs[0];
  if (channelOutput.amount !== expectedTotal) {
    throw new Error(
      `funding draft channel output is ${channelOutput.amount.toString()} atoms, expected ${expectedTotal.toString()}`,
    );
  }
  if (normalizeHex(channelOutput.tokenId) !== normalizeHex(tokenId)) {
    throw new Error('funding draft channel output pays the wrong token');
  }
  if (!input.address) throw new Error('funding draft input has no address');
  let outputTotal = 0n;
  for (const output of draft.outputs) {
    outputTotal += output.amount;
    if (output === channelOutput) continue;
    // Change is the only other permitted output, and it must return to the coin
    // that funded the draft — never to an address the dApp chose.
    if (normalizeHex(output.address) !== normalizeHex(input.address)) {
      throw new Error('funding draft creates an output to an address that is not the funding coin owner');
    }
  }
  if (outputTotal !== input.amount) {
    throw new Error('funding draft does not conserve its input value');
  }
  return draft;
}

/**
 * Reference wallet funding-witness builder.
 *
 * The wallet signs the exact funding digest produced by `buildChannelOpening`
 * and supplies the coin proof + address script. The lease is committed on
 * success and burned on failure, so a failed open never reuses a WOTS leaf.
 *
 * R2-WIT-2: every field the wallet trusts is re-derived here — the channel
 * script from the channel terms, the transaction shape from the channel total,
 * and the broadcast bytes from the draft the digest covers. Nothing is checked
 * against itself.
 */
export function createWalletFundingWitnessBuilder(
  options: WalletFundingWitnessBuilderOptions,
): FundingWitnessBuilder {
  return {
    async build({ plan }) {
      assertPlanScriptMatchesChannelTerms(plan, options.signer.publicKeyDigest);
      const draft = assertFundingDraftShape(plan);
      // The bytes that will be broadcast must be the bytes the digest covers.
      // `finalizeChannelOpening` submits `plan.fundingTxBytes`; if those bytes
      // differ from the (verified) draft, the wallet would sign one transaction
      // and broadcast another.
      const draftBytes = omniaDraftToCanonicalMinimaBytes(draft);
      if (!plan.fundingTxBytes || !sameBytes(draftBytes, plan.fundingTxBytes)) {
        throw new Error('funding plan transaction bytes do not match its funding draft');
      }
      const expectedDigest = Buffer.from(computeOmniaTxDigest(draft)).toString('hex');
      if (expectedDigest !== Buffer.from(plan.fundingDigest).toString('hex')) {
        throw new Error('funding plan digest does not match its funding draft');
      }

      const purpose = options.purpose ?? 'channel-funding';
      const reservation = await options.leaseProvider.reserveKeyUse({
        treeId: `omnia-channel-${plan.channel.channelId}`,
        purpose,
        payloadHash: bytesToHex(plan.fundingDigest),
      });

      try {
        const [coinProof, fundingScript] = await Promise.all([
          options.proofs.getCoinProof(plan.inputCoinId, reservation.leaseToken),
          options.proofs.getFundingScript(plan.inputCoinId),
        ]);
        // The change output returns to this script's address: prove the script
        // the provider returned really is the funding coin's owner script.
        if (normalizeHex(scriptAddress(fundingScript)) !== normalizeHex(draft.inputs[0].address)) {
          throw new Error('funding script does not belong to the funding coin');
        }

        const signature = await options.signer.sign(plan.fundingDigest, reservation.indices);
        await options.leaseProvider.commitKeyUse(reservation.reservationId, bytesToHex(plan.fundingDigest));

        return {
          fundingWitnessBytes: serializeOmniaWitness({
            signatures: [signature],
            coinProofs: [coinProof],
            scriptProofs: [buildScriptProof(fundingScript)],
          }),
        };
      } catch (error) {
        await options.leaseProvider
          .burnReservation(reservation.reservationId, 'funding witness build failed')
          .catch(() => undefined);
        throw error;
      }
    },
  };
}

/**
 * Funding proof provider backed by a `ChainStateProvider` that supports
 * `exportCoin` and `getAddressInfo` (for example a self-hosted Minima RPC node).
 *
 * Hosted providers that cannot export coin proofs fail closed with an explicit
 * error instead of fabricating a witness.
 */
export function createChainFundingProofProvider(
  chainProvider: ChainStateProvider,
): FundingProofProvider {
  return {
    async getCoinProof(coinId) {
      if (!chainProvider.exportCoin) {
        throw new Error(
          'Funding witness requires a chain provider that supports coin export (coinexport)',
        );
      }
      const exported = await chainProvider.exportCoin(coinId);
      if (!exported) throw new Error(`No coin export available for ${coinId}`);
      return hexToBytes(exported.data.replace(/^0x/i, ''));
    },

    async getFundingScript(coinId) {
      if (!chainProvider.getAddressInfo) {
        throw new Error(
          'Funding witness requires a chain provider that supports address info',
        );
      }
      const coin = await chainProvider.getCoin(coinId);
      if (!coin) throw new Error(`Funding coin ${coinId} not found`);
      const info = await chainProvider.getAddressInfo(coin.address);
      if (!info) throw new Error(`No address info available for ${coin.address}`);
      return info.script;
    },
  };
}
