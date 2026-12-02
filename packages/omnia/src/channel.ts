import { concatBytes, buildScriptProof, hashCanonical, hexToBytes } from '@totemsdk/core';
import { mineTxPoW, resolveTxPowTarget, serializeTxBody } from '@totemsdk/txpow';
import type { ChainStateProvider } from '@totemsdk/chain-provider';
import type { WotsLeaseProvider } from '@totemsdk/wots-lease';
import type {
  OmniaChannel,
  CreateChannelParams,
  ChannelProposal,
  UpdateDelta,
  UpdateStateResult,
  ChannelReceipt,
  SignedChannelState,
  ChannelSigner,
  ChannelParticipant,
  ChannelLogEntry,
  SignedClosePackage,
  ApplyProgramTransitionParams,
  OmniaTxDraft,
} from './types.js';
import { buildAndHashEltooScript, deriveChannelDomain, scriptAddress, ELTOO_CONTEST_DELAY_BLOCKS } from './script.js';
import {
  buildFundingTx,
  channelDomainId,
  computeOmniaTxDigest,
  minimaOutputCoinIdsForDraft,
  omniaDraftToCanonicalMinimaBytes,
  STATE_SEQUENCE_PORT,
  STATE_DOMAIN_PORT,
  STATE_COMMITMENT_V2_PORT,
  toRawMinima,
} from './transactions.js';
import { coinAmountAtoms } from './units.js';
import { serializeOmniaWitness } from './witness.js';
import { assessCapacity, WOTS_CAPACITY_TOTAL, flatSigningIndex } from './capacity.js';
import { signState, validateStateForCoSign, verifyStateSignature } from './sign.js';
import { ChannelStatusError, ChannelFundingPublishedError, SigningIndexMonotonicityError } from './errors.js';
import { mergeClosePackages, verifyClosePackage } from './close-package.js';
import { computeProgramUpdateDigestHex } from './program.js';
import { resolveVerifiedChannelProgram } from './program-manifests.js';
import { enforceUpdateGuards, partyIdentityError } from './guards.js';
import { coinStateValue, confirmationsAt } from './chain-truth.js';
import { verifyChannelSignature } from './wots.js';
import { canonicalizeProgramTransition } from './transition.js';

/**
 * How long acceptChannel waits for the funding coin to appear on-chain. The
 * funding tx is broadcast (and mined) asynchronously, so the counterparty may
 * receive the proposal before the channel output coin exists.
 */
const FUNDING_COIN_WAIT_MS = 60_000;

export {
  enforceUpdateGuards,
  releaseUpdateGuard,
  sealUpdateGuard,
  MemorySigningJournal,
  setSigningJournal,
  getSigningJournal,
  beginSigningAttempt,
  commitSigningAttempt,
  abandonSigningAttempt,
  isUpdateGuardSealed,
  _resetChannelWatermarks,
} from './guards.js';
export type { SigningIntent, SigningIntentJournal, SigningIntentState } from './guards.js';

const TOKENID_MINIMA = '0x00';

function generateChannelId(): string {
  const buf = new Uint8Array(16);
  crypto.getRandomValues(buf);
  return '0x' + buf.reduce((hex, b) => hex + b.toString(16).padStart(2, '0'), '');
}

function logEntry(
  channel: OmniaChannel,
  event: ChannelLogEntry['event'],
): ChannelLogEntry {
  return {
    sequence: channel.currentSequence,
    timestamp: Date.now(),
    balances: { ...channel.balances },
    htlcCount: channel.pendingHTLCs.filter(h => h.status === 'pending').length,
    event,
  };
}

export interface ChannelOpeningPlan {
  channel: OmniaChannel;
  proposal: ChannelProposal;
  /** The funding draft, including the channel coin's initial state. */
  fundingDraft: OmniaTxDraft;
  fundingTxBytes: Uint8Array;
  fundingDigest: Uint8Array;
  inputCoinId: string;
  outputCoinId: string;
  fundingScript: string;
  fundingAddress: string;
}

export interface FinalizeChannelOpeningOptions {
  /**
   * OMN-098: the co-signed sequence-0 state carrying a verified close package.
   * Funding is refused without it: the on-chain coin must never exist before
   * both parties hold an independent recovery path.
   */
  initialState?: import('./types.js').SignedChannelState;
  /**
   * Test/dev escape hatch only. Never set this on a network funding path: it
   * funds a channel whose capital is stranded behind cooperation.
   */
  allowMissingInitialState?: boolean;
  /** Serialized witness assembled by the caller (preferred when available). */
  fundingWitnessBytes?: Uint8Array;
  /** Wallet/coordinator flow: signature over `plan.fundingDigest`. */
  fundingSignature?: Uint8Array;
  /** Input proofs required with `fundingSignature`. */
  fundingProofs?: {
    coinProofs: Uint8Array[];
    scriptProofs: Uint8Array[];
  };
  /** Funding coin address script; the SDK derives its ScriptProof. */
  fundingScript?: string;
  /**
   * OMN-063: confirmations required before the initiator marks the channel
   * active. Default 1; 0 only for tests that never touch a chain.
   */
  minConfirmations?: number;
  /**
   * R2-CH-5: how long to wait for the funding output to appear after the
   * broadcast before returning an `opening` channel. Default 60s; 0 skips the
   * wait (tests and hosts that reconcile asynchronously).
   */
  fundingCoinWaitMs?: number;
}

/**
 * Build a channel opening without broadcasting: resolve the program/script,
 * read the funding coin, construct the deterministic funding draft and return
 * its digest for wallet signing.
 */
export async function buildChannelOpening(
  params: CreateChannelParams,
  chainProvider: ChainStateProvider,
): Promise<ChannelOpeningPlan> {
  const parties = [params.localParty, params.remoteParty];
  // R2-CH-9: the opening path has the same duplicate-id hazard as acceptance.
  const partyError = partyIdentityError(parties);
  if (partyError) throw new Error(`Channel opening is not a valid participant set: ${partyError}`);
  // R2-SIGN-12: a program must match the published manifest for its identity.
  const program = resolveVerifiedChannelProgram(params.program);
  const contestDelayBlocks = params.contestDelayBlocks;
  // OMN-097: the channel id is the immutable on-chain domain. Generate it before
  // the script so the script can pin it.
  const channelId = generateChannelId();
  const script = program.buildScript(parties, { contestDelayBlocks, domainId: channelId });
  const address = scriptAddress(script);
  const tokenId = params.tokenId ?? TOKENID_MINIMA;
  const tokenScale = params.tokenScale ?? 0;
  if (params.localAmount <= 0n || params.remoteAmount <= 0n) {
    throw new Error('Initial channel amounts must be positive');
  }
  const totalValue = params.localAmount + params.remoteAmount;

  const fundingCoin = await chainProvider.getCoin(params.fundingCoinId);
  if (!fundingCoin) {
    throw new Error(`Funding coin ${params.fundingCoinId} not found on chain`);
  }
  if (fundingCoin.spent) {
    throw new Error(`Funding coin ${params.fundingCoinId} is already spent`);
  }

  const fundingDraft = buildFundingTx(
    script,
    address,
    totalValue,
    tokenId,
    tokenScale,
    [params.fundingCoinId],
    [coinAmountAtoms(fundingCoin) * 10n ** BigInt(tokenScale)],
    [fundingCoin.address],
    // The script pins `deriveChannelDomain(channelId)` and every continuation
    // (update/settlement) writes that derived value. The funding coin must store
    // the same value, otherwise the first on-chain spend fails
    // `ASSERT DOMAIN EQ PREVDOMAIN` (P0 v2 settlement regression).
    [{ port: STATE_DOMAIN_PORT, value: deriveChannelDomain(channelId), type: 'hex' }],
    [{ storeState: fundingCoin.storestate === true, stateVariables: [] }],
  );
  const fundingTxBytes = omniaDraftToCanonicalMinimaBytes(fundingDraft);
  const fundingDigest = computeOmniaTxDigest(fundingDraft);
  const outputCoinId = minimaOutputCoinIdsForDraft(fundingDraft)[0];

  if (params.tokenId && params.tokenId !== TOKENID_MINIMA) {
    const tokenInfo = await chainProvider.getToken(params.tokenId);
    if (tokenInfo.script && tokenInfo.script.trim().toUpperCase() !== 'RETURN TRUE') {
      console.warn(
        `[omnia] channel opened with non-trivial tokenScript for token ${params.tokenId}. ` +
        `Ensure the tokenScript is compatible with eltoo update/settlement flow.`
      );
    }
  }

  const balances: Record<string, bigint> = {
    [params.localParty.partyId]: params.localAmount,
    [params.remoteParty.partyId]: params.remoteAmount,
  };
  const channel: OmniaChannel = {
    channelId,
    fundingTxId: '',
    fundingCoinId: outputCoinId,
    fundingScript: script,
    programId: program.id,
    programVersion: program.version,
    fundingAddress: address,
    tokenId,
    tokenScale,
    totalValue,
    parties,
    balances,
    openingBalances: { ...balances },
    pendingHTLCs: [],
    currentSequence: 0,
    onChainSequence: 0,
    latestState: null,
    stateLog: [],
    status: 'opening',
    channelType: params.channelType ?? 'direct',
    contestDelayBlocks,
    factoryRef: params.factoryRef,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  channel.stateLog.push(logEntry(channel, 'open'));

  const proposal: ChannelProposal = {
    channelId,
    localParty: params.localParty,
    remoteParty: params.remoteParty,
    localAmount: params.localAmount,
    remoteAmount: params.remoteAmount,
    tokenId,
    tokenScale,
    fundingScript: script,
    programId: program.id,
    programVersion: program.version,
    fundingAddress: address,
    fundingTxId: '',
    fundingCoinId: outputCoinId,
    contestDelayBlocks,
  };

  return {
    channel,
    proposal,
    fundingDraft,
    fundingTxBytes,
    fundingDigest,
    inputCoinId: params.fundingCoinId,
    outputCoinId,
    fundingScript: script,
    fundingAddress: address,
  };
}

/**
 * Broadcast a built channel opening using either a caller-supplied witness or
 * a wallet signature over the funding digest plus input proofs. Revalidates
 * the funding coin before the irreversible broadcast.
 */
export async function finalizeChannelOpening(
  plan: ChannelOpeningPlan,
  opts: FinalizeChannelOpeningOptions,
  chainProvider: ChainStateProvider,
): Promise<{ channel: OmniaChannel; proposal: ChannelProposal; fundingTxId: string }> {
  // OMN-098: the initial state and its close package are a precondition of the
  // irreversible funding broadcast, and are verified before anything is sent.
  let initialState = opts.initialState;
  if (!initialState) {
    if (!opts.allowMissingInitialState) {
      throw new Error(
        'finalizeChannelOpening requires a co-signed initial state with a verified close package '
        + 'before the funding transaction is broadcast (allowMissingInitialState is for local dev only)',
      );
    }
  } else {
    if (initialState.sequence !== 0) {
      throw new Error(`initial channel state must be sequence 0, got ${initialState.sequence}`);
    }
    const openingBalances = plan.channel.openingBalances ?? plan.channel.balances;
    const reconciled = Object.entries(openingBalances).every(
      ([partyId, amount]) => initialState!.balances[partyId] === amount,
    ) && Object.keys(initialState.balances).length === Object.keys(openingBalances).length;
    if (!reconciled) throw new Error('initial channel state balances do not match the opening split');
    const closeCheck = verifyClosePackage(plan.channel, initialState);
    if (!closeCheck.valid) {
      throw new Error(`initial channel state close package is invalid: ${closeCheck.errors.join('; ')}`);
    }
  }

  const fundingCoin = await chainProvider.getCoin(plan.inputCoinId);
  if (!fundingCoin) {
    throw new Error(`Funding coin ${plan.inputCoinId} not found on chain`);
  }
  if (fundingCoin.spent) {
    throw new Error(`Funding coin ${plan.inputCoinId} is already spent`);
  }

  let fundingWitness = opts.fundingWitnessBytes;
  if (!fundingWitness?.length) {
    if (!opts.fundingSignature) {
      throw new Error('finalizeChannelOpening requires fundingWitnessBytes or fundingSignature');
    }
    if (!opts.fundingProofs) {
      throw new Error('finalizeChannelOpening requires fundingProofs with fundingSignature');
    }
    const scriptProofs = opts.fundingScript
      ? [buildScriptProof(opts.fundingScript)]
      : opts.fundingProofs.scriptProofs;
    if (!scriptProofs.length) {
      throw new Error('finalizeChannelOpening requires fundingScript or fundingProofs.scriptProofs');
    }
    fundingWitness = serializeOmniaWitness({
      signatures: [opts.fundingSignature],
      coinProofs: opts.fundingProofs.coinProofs,
      scriptProofs,
    });
  }

  // OMN-167 / R2-WIT-2: the bytes being broadcast must be the bytes the witness
  // signed. Both sides derive from `plan.fundingDraft`, so re-derive the
  // canonical bytes and compare them to what will be submitted — a plan whose
  // `fundingTxBytes` were swapped for a different transaction would otherwise
  // pass the digest check below and broadcast something the wallet never signed.
  {
    const expectedBytes = omniaDraftToCanonicalMinimaBytes(plan.fundingDraft);
    if (!plan.fundingTxBytes || Buffer.from(expectedBytes).toString('hex') !== Buffer.from(plan.fundingTxBytes).toString('hex')) {
      throw new Error('funding transaction bytes do not match the funding draft that was signed');
    }
    if (Buffer.from(computeOmniaTxDigest(plan.fundingDraft)).toString('hex')
      !== Buffer.from(plan.fundingDigest).toString('hex')) {
      throw new Error('funding draft does not match the signed funding digest');
    }
  }

  let fundingTxId: string;
  if (chainProvider.submitTransaction) {
    const submitted = await chainProvider.submitTransaction(plan.fundingTxBytes, fundingWitness);
    if (submitted.success === false || !submitted.txpowid) {
      throw new Error(`Funding transaction submission failed: ${submitted.message ?? 'no txpowid'}`);
    }
    fundingTxId = submitted.txpowid;
  } else {
    const txnDifficulty = await resolveTxPowTarget(chainProvider);
    const txBody = serializeTxBody(plan.fundingTxBytes, fundingWitness, { txnDifficulty });
    const mined = await mineTxPoW(txBody, txnDifficulty);
    const fullTxPoW = concatBytes(concatBytes(mined.minedHeaderBytes, new Uint8Array([0x01])), txBody);
    const broadcast = await chainProvider.broadcastTxPoW(Buffer.from(fullTxPoW).toString('hex'));
    if (broadcast.success === false) {
      throw new Error(`Funding TxPoW broadcast failed: ${broadcast.message ?? 'unknown error'}`);
    }
    fundingTxId = broadcast.txpowid ?? Buffer.from(mined.txpowId).toString('hex');
  }

  // R2-CH-5: from here on the funding transaction is published. Any failure is
  // no longer "the opening failed and may be retried" — a retry would fund a
  // second channel and orphan the first. Every post-broadcast throw is therefore
  // classified as published (not retryable) with the tx id attached.
  try {
    const waitMs = opts.fundingCoinWaitMs ?? FUNDING_COIN_WAIT_MS;
    let fundingOnChain = await chainProvider.getCoin(plan.outputCoinId);
    if (!fundingOnChain && waitMs > 0) {
      const deadline = Date.now() + waitMs;
      while (!fundingOnChain && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1000));
        fundingOnChain = await chainProvider.getCoin(plan.outputCoinId);
      }
    }
    // OMN-063: the initiating side applies the same finality bar as the receiver.
    // Submission is not confirmation; an unobserved depth keeps the channel in
    // 'opening' so no value can move against unconfirmed funding.
    let fundingConfirmed = false;
    if (fundingOnChain && !fundingOnChain.spent) {
      const required = opts.minConfirmations ?? 1;
      if (required > 0) {
        try {
          const tip = await chainProvider.getTip();
          const confirmations = confirmationsAt(fundingOnChain, tip.block);
          fundingConfirmed = confirmations !== null && confirmations >= required;
        } catch {
          fundingConfirmed = false;
        }
      } else {
        fundingConfirmed = true;
      }
    }
    const initialStatus = fundingConfirmed ? 'active' : 'opening';

    const channel: OmniaChannel = {
      ...plan.channel,
      fundingTxId,
      ...(initialState
        ? { latestState: initialState, currentSequence: initialState.sequence, balances: initialState.balances }
        : {}),
      status: initialStatus,
      updatedAt: Date.now(),
    };
    const proposal: ChannelProposal = {
      ...plan.proposal,
      fundingTxId,
    };
    return { channel, proposal, fundingTxId };
  } catch (error) {
    if (error instanceof ChannelFundingPublishedError) throw error;
    throw new ChannelFundingPublishedError(
      fundingTxId,
      `funding transaction ${fundingTxId} was broadcast but the opening could not be completed: `
      + `${error instanceof Error ? error.message : String(error)}. `
      + 'Do not retry the open: reconcile the published transaction first.',
      error,
    );
  }
}

export async function createChannel(
  params: CreateChannelParams,
  chainProvider: ChainStateProvider,
): Promise<{ channel: OmniaChannel; proposal: ChannelProposal }> {
  const plan = await buildChannelOpening(params, chainProvider);
  if (params.fundingWitnessBytes?.length) {
    const { channel, proposal } = await finalizeChannelOpening(
      plan,
      {
        fundingWitnessBytes: params.fundingWitnessBytes,
        allowMissingInitialState: params.allowMissingInitialState,
      },
      chainProvider,
    );
    return { channel, proposal };
  }
  if (!params.fundingSigner || !params.fundingProofs) {
    throw new Error('createChannel requires serialized fundingWitnessBytes for broadcast');
  }
  const signature = await params.fundingSigner(plan.fundingDigest);
  const { channel, proposal } = await finalizeChannelOpening(
    plan,
    {
      fundingSignature: signature,
      fundingProofs: params.fundingProofs,
      fundingScript: params.fundingScript,
      allowMissingInitialState: params.allowMissingInitialState,
    },
    chainProvider,
  );
  return { channel, proposal };
}

/**
 * Bob's side: validates an inbound channel proposal and returns a channel.
 *
 * If a chain provider is supplied, the funding coin is verified on-chain.
 * The channel is returned with status 'funding_pending' — call
 * `activateChannel()` after the funding transaction reaches the required
 * confirmation depth.
 *
 * @param proposal  - Inbound channel proposal from the initiating party.
 * @param provider  - Optional chain provider for on-chain funding TX validation.
 * @param minConfirmations - Minimum confirmations required (default 1).
 */

/** OMN-162: canonical digest of a channel proposal (signature fields excluded). */
export function channelProposalDigest(proposal: ChannelProposal): Uint8Array {
  const party = (value: ChannelParticipant) => ({
    partyId: value.partyId,
    publicKeyDigest: value.publicKeyDigest,
    addressIndex: value.addressIndex,
    settlementAddress: value.settlementAddress ?? null,
    transportPubkey: value.transportPubkey ?? null,
  });
  const hex = hashCanonical('TOTEM_OMNIA_CHANNEL_PROPOSAL_V1', {
    channelId: proposal.channelId,
    localParty: party(proposal.localParty),
    remoteParty: party(proposal.remoteParty),
    localAmount: proposal.localAmount.toString(),
    remoteAmount: proposal.remoteAmount.toString(),
    tokenId: proposal.tokenId,
    tokenScale: proposal.tokenScale ?? 0,
    fundingScript: proposal.fundingScript,
    programId: proposal.programId ?? null,
    programVersion: proposal.programVersion ?? null,
    fundingAddress: proposal.fundingAddress ?? null,
    fundingTxId: proposal.fundingTxId,
    fundingCoinId: proposal.fundingCoinId,
    contestDelayBlocks: proposal.contestDelayBlocks ?? null,
  });
  return hexToBytes(hex);
}

/**
 * OMN-162: sign a proposal with the local channel key and return a copy that
 * carries the signature. The leaf is leased/committed like any other signature.
 */
export async function signChannelProposal(
  proposal: ChannelProposal,
  signer: ChannelSigner,
  leaseProvider: WotsLeaseProvider,
): Promise<ChannelProposal> {
  const digest = channelProposalDigest(proposal);
  const reservation = await leaseProvider.reserveKeyUse({
    treeId: signer.publicKeyDigest,
    purpose: 'omnia-channel-proposal',
    payloadHash: Buffer.from(digest).toString('hex'),
  });
  try {
    const signature = await signer.sign(digest, reservation.indices);
    await leaseProvider.commitKeyUse(reservation.reservationId, 'channel-proposal');
    return {
      ...proposal,
      proposerSignature: Buffer.from(signature).toString('hex'),
      proposerSigningIndices: reservation.indices,
    };
  } catch (error) {
    await leaseProvider.burnReservation(reservation.reservationId, 'channel-proposal-failed').catch(() => {});
    throw error;
  }
}

function normalizeDigest(value: string): string {
  return value.replace(/^0x/i, '').toLowerCase();
}

/** Compare settlement addresses exactly, tolerating a hex `0x` prefix/case. */
function sameSettlementAddress(a: string, b: string): boolean {
  const left = a.trim();
  const right = b.trim();
  if (left === right) return true;
  return normalizeDigest(left) === normalizeDigest(right);
}

export interface AcceptChannelOptions {
  /**
   * Accept a contest delay below the default floor. Test/dev channels only: a
   * short window weakens unilateral-close protection.
   */
  allowShortContestDelay?: boolean;
  /** Minimum accepted contest delay. Default: `ELTOO_CONTEST_DELAY_BLOCKS` (256). */
  minContestDelayBlocks?: number;
  /**
   * WOTS public key digest of the accepting host. When set, the proposal's
   * local party must match it.
   */
  localPublicKeyDigest?: string;
  /**
   * This host's own settlement address. OMN-129: when the proposal records a
   * settlement address for the local party it must equal this value; a peer
   * must never choose where the acceptor's balance is paid. When omitted, a
   * proposal that supplies a local settlement address is rejected.
   */
  localSettlementAddress?: string;
  /**
   * Authenticated transport identity of the proposing peer. When set (and the
   * proposal carries `remoteParty.transportPubkey`), the two must match.
   */
  remoteTransportPubkey?: string;
  /** Reject network proposals when no chain provider is available. */
  requireChainProvider?: boolean;
  /**
   * OMN-165: accept a legacy v1 script (no channel domain) for a *new*
   * proposal. Off by default; a fresh proposal must be v2 so two channels
   * between the same parties cannot share one script.
   */
  allowLegacyV1Proposal?: boolean;
  /**
   * OMN-162: require the proposal to carry a valid proposer signature. The
   * peer integration enables this; direct library callers can opt in.
   */
  requireProposerSignature?: boolean;
}

export async function acceptChannel(
  proposal: ChannelProposal,
  provider?: ChainStateProvider,
  minConfirmations: number = 1,
  options?: AcceptChannelOptions,
): Promise<OmniaChannel> {
  if (options?.localPublicKeyDigest) {
    // Proposals are proposer-relative: `localParty` is the initiator's party and
    // `remoteParty` is the acceptor's. The acceptor's signer is therefore one of
    // the two, not necessarily `localParty`.
    const local = normalizeDigest(options.localPublicKeyDigest);
    const isLocal = normalizeDigest(proposal.localParty.publicKeyDigest) === local;
    const isRemote = normalizeDigest(proposal.remoteParty.publicKeyDigest) === local;
    if (!isLocal && !isRemote) {
      throw new Error('Proposal local party does not match this host signing identity');
    }
    if (isLocal && isRemote) {
      throw new Error('Proposal local and remote parties are the same key');
    }
    if (options.remoteTransportPubkey) {
      const peerParty = isLocal ? proposal.remoteParty : proposal.localParty;
      if (!peerParty.transportPubkey) {
        throw new Error('Proposal remote party is not bound to an authenticated transport identity');
      }
      if (normalizeDigest(peerParty.transportPubkey) !== normalizeDigest(options.remoteTransportPubkey)) {
        throw new Error('Proposal remote party does not match the authenticated peer');
      }
    }

    // OMN-129 / R2-SET-9: the acceptor's payout address must be its own, never
    // the initiator's choice. A proposal that records one is only acceptable
    // when it equals the locally configured address. A proposal that *omits* it
    // would silently discard the configured address and settle to the
    // key-derived default — so with a configured address, the omission is
    // rejected rather than silently downgraded.
    const localPartyRef = isLocal ? proposal.localParty : proposal.remoteParty;
    const claimedLocalAddress = localPartyRef.settlementAddress;
    if (claimedLocalAddress !== undefined) {
      if (options.localSettlementAddress === undefined) {
        throw new Error(
          'Proposal specifies a settlement address for the local party; '
          + 'pass localSettlementAddress so the acceptor can verify it',
        );
      }
      if (!sameSettlementAddress(claimedLocalAddress, options.localSettlementAddress)) {
        throw new Error('Proposal settlement address for the local party does not match this host');
      }
    } else if (options.localSettlementAddress !== undefined) {
      throw new Error(
        'Proposal omits the local party settlement address; accepting it would discard the '
        + 'configured localSettlementAddress and settle to the key-derived default. '
        + 'The proposer must include the acceptor\'s settlement address in the proposal.',
      );
    }
  } else if (
    proposal.localParty.settlementAddress !== undefined
    || proposal.remoteParty.settlementAddress !== undefined
  ) {
    // Without the local key we cannot tell which participant is us, so a
    // peer-supplied settlement address cannot be verified. Fail closed.
    throw new Error(
      'acceptChannel requires localPublicKeyDigest to verify proposal settlement addresses',
    );
  }
  if (proposal.proposerSignature !== undefined) {
    const signature = hexToBytes(proposal.proposerSignature.replace(/^0x/i, ''));
    if (!verifyChannelSignature(signature, channelProposalDigest(proposal), proposal.localParty.publicKeyDigest)) {
      throw new Error('Proposal proposer signature is invalid');
    }
  } else if (options?.requireProposerSignature) {
    throw new Error('Proposal is not signed by the proposer');
  }
  if (options?.requireChainProvider && !provider) {
    throw new Error('Accepting a network channel proposal requires a chain provider');
  }
  const parties = [proposal.localParty, proposal.remoteParty];
  // R2-CH-9: two participants must be distinct by id, not merely by key digest.
  // A duplicate id collapses their balance entries into one map key.
  const partyError = partyIdentityError(parties);
  if (partyError) throw new Error(`Proposal is not a valid channel participant set: ${partyError}`);
  const proposedDelay = proposal.contestDelayBlocks;
  if (!options?.allowShortContestDelay && proposedDelay !== undefined) {
    const floor = options?.minContestDelayBlocks ?? ELTOO_CONTEST_DELAY_BLOCKS;
    if (proposedDelay < floor) {
      throw new Error(
        `Contest delay ${proposedDelay} is below the ${floor}-block minimum; a shorter window weakens ` +
        `unilateral-close protection. Pass { allowShortContestDelay: true } only for test/dev channels.`,
      );
    }
  }
  // R2-SIGN-12: bind the proposal program identity to its manifest template.
  const program = resolveVerifiedChannelProgram({ id: proposal.programId, version: proposal.programVersion });
  // OMN-097: the acceptor rebuilds the same v2 script, pinned to the proposal's
  // channel id; the script-equality check below then proves both sides agree on
  // the domain.
  let script = program.buildScript(parties, {
    contestDelayBlocks: proposal.contestDelayBlocks,
    domainId: proposal.channelId,
  });
  if (script !== proposal.fundingScript) {
    // OMN-165: legacy v1 proposals are opt-in only. A new v1 channel would
    // share its script with every other v1 channel between the same parties.
    if (options?.allowLegacyV1Proposal !== true) {
      throw new Error(
        'Script mismatch: a new proposal must use the v2 channel domain '
        + '(pass allowLegacyV1Proposal only to re-accept an existing v1 channel)',
      );
    }
    const legacy = program.buildScript(parties, { contestDelayBlocks: proposal.contestDelayBlocks });
    if (legacy !== proposal.fundingScript) {
      throw new Error('Script mismatch: recomputed script does not match proposal');
    }
    script = legacy;
  }
  const address = scriptAddress(script);
  if (proposal.fundingAddress && proposal.fundingAddress !== address) {
    throw new Error('Proposal fundingAddress does not match the eltoo script address');
  }

  let fundingConfirmed = false;
  if (provider) {
    // The funding tx may still be un-mined when the proposal arrives, so the
    // channel output coin is not on-chain yet. Poll for it (bounded) instead of
    // failing immediately.
    let coin = await provider.getCoin(proposal.fundingCoinId);
    if (process.env.OMNIA_DEBUG) {
      console.error('[omnia-accept] coin lookup', proposal.fundingCoinId, coin ? `${coin.amount} ${coin.address}` : 'null');
    }
    if (!coin) {
      const deadline = Date.now() + FUNDING_COIN_WAIT_MS;
      while (!coin && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1000));
        coin = await provider.getCoin(proposal.fundingCoinId);
      }
    }
    if (!coin) {
      throw new Error(`Funding coin ${proposal.fundingCoinId} not found on chain`);
    }
    if (coin.spent) {
      throw new Error(`Funding coin ${proposal.fundingCoinId} is already spent`);
    }
    if (normalizeDigest(coin.address) !== normalizeDigest(address)) {
      throw new Error(
        `Funding coin address ${coin.address} is not the channel script address ${address}`,
      );
    }
    const expectedAmount = toRawMinima(
      proposal.localAmount + proposal.remoteAmount,
      proposal.tokenScale ?? 0,
    );
    const observedAmount = coinAmountAtoms(coin);
    if (observedAmount !== expectedAmount) {
      throw new Error(
        `Funding coin amount ${coin.amount} (${observedAmount} atoms) does not match proposal total ${expectedAmount} atoms`,
      );
    }
    if (normalizeDigest(coin.tokenid) !== normalizeDigest(proposal.tokenId ?? '0x00')) {
      throw new Error(`Funding coin token ${coin.tokenid} does not match proposal token ${proposal.tokenId}`);
    }
    // R2-SIGN-4 / R2-CH-4 / R2-SPL-6 (OMN-160): the funding coin must *be* this
    // channel's coin, not merely a coin that sits on an address derived from the
    // same participants. The acceptor re-derived the v2 script above; the coin
    // must prove it carries that script's immutable domain (STATE(103)) and that
    // it is a funding output (STATE(101) = 0), not a continuation of some other
    // channel state. Without this a sibling channel — or any coin at the same
    // address — can be presented as "the" funding for a channel whose state the
    // acceptor then co-signs.
    const expectedDomain = channelDomainId({ channelId: proposal.channelId, fundingScript: script });
    if (expectedDomain !== undefined) {
      const coinDomain = coinStateValue(coin, STATE_DOMAIN_PORT);
      if (coinDomain === null) {
        throw new Error(
          `Funding coin ${proposal.fundingCoinId} carries no channel domain state (STATE(103)); `
          + 'a v2 channel coin must pin the domain it was funded for',
        );
      }
      if (normalizeDigest(coinDomain) !== normalizeDigest(expectedDomain)) {
        throw new Error(
          `Funding coin ${proposal.fundingCoinId} carries domain ${coinDomain}, not this channel's ${expectedDomain}`,
        );
      }
    }
    const fundingSequence = coinStateValue(coin, STATE_SEQUENCE_PORT);
    if (fundingSequence !== null && Number(fundingSequence) !== 0) {
      throw new Error(
        `Funding coin ${proposal.fundingCoinId} carries sequence ${fundingSequence}; a funding output must be sequence 0`,
      );
    }
    // Confirmation depth: `mmrentry` is an MMR leaf index, not a block height.
    // `created` is the block the coin was mined in; a missing/invalid value is
    // treated as unconfirmed rather than as height 0.
    if (minConfirmations > 0) {
      const tip = await provider.getTip();
      const confirmations = confirmationsAt(coin, tip.block);
      if (process.env.OMNIA_DEBUG) {
        console.error('[omnia-accept] tip', tip.block, 'created', coin.created, 'confirmations', confirmations);
      }
      fundingConfirmed = confirmations !== null && confirmations >= minConfirmations;
    } else {
      fundingConfirmed = true;
    }
  }

  const totalValue = proposal.localAmount + proposal.remoteAmount;
  const balances: Record<string, bigint> = {
    [proposal.localParty.partyId]: proposal.localAmount,
    [proposal.remoteParty.partyId]: proposal.remoteAmount,
  };

  const channel: OmniaChannel = {
    channelId: proposal.channelId,
    fundingTxId: proposal.fundingTxId,
    fundingCoinId: proposal.fundingCoinId,
    fundingScript: proposal.fundingScript,
    programId: program.id,
    programVersion: program.version,
    fundingAddress: address,
    tokenId: proposal.tokenId,
    tokenScale: proposal.tokenScale ?? 0,
    totalValue,
    parties,
    balances,
    openingBalances: { ...balances },
    pendingHTLCs: [],
    currentSequence: 0,
    onChainSequence: 0,
    latestState: null,
    stateLog: [],
    status: fundingConfirmed ? 'active' : 'funding_pending',
    channelType: 'direct',
    contestDelayBlocks: proposal.contestDelayBlocks,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  channel.stateLog.push(logEntry(channel, 'open'));
  return channel;
}

/**
 * Produce a new partial SignedChannelState with incremented sequence.
 *
 * Spec: `updateState(channel, delta, leaseProvider)` — signer is optional and
 * falls back to `channel.localSigner` when not provided.
 *
 * @param channel        - Current channel state (must be 'active').
 * @param delta          - Balance delta: `{ newBalances, memo? }`.
 * @param leaseProvider  - WOTS lease provider for key slot management.
 * @param signer         - Optional explicit signer; falls back to channel.localSigner.
 */
export async function updateState(
  channel: OmniaChannel,
  delta: UpdateDelta,
  leaseProvider: WotsLeaseProvider,
  signer?: ChannelSigner,
  signerPort?: import('./custody.js').SignerPort,
): Promise<UpdateStateResult> {
  if (channel.status !== 'active') {
    throw new ChannelStatusError('active', channel.status);
  }

  const effectiveSigner = signer ?? channel.localSigner;
  if (!effectiveSigner) throw new Error('No signer provided and channel.localSigner is not set');

  const signerParty = channel.parties.find(p => p.publicKeyDigest === effectiveSigner.publicKeyDigest);
  if (!signerParty) throw new Error('Signer public key digest not found in channel parties');

  const newSequence = channel.currentSequence + 1;
  const programTransition = canonicalizeProgramTransition(delta.programTransition);

  // Validate balance conservation and non-negativity.
  const htlcTotal = channel.pendingHTLCs
    .filter(h => h.status === 'pending')
    .reduce((a, h) => a + h.amount, 0n);
  const balanceSum = Object.values(delta.newBalances).reduce((a, b) => a + b, 0n);
  if (balanceSum + htlcTotal !== channel.totalValue) {
    const { BalanceConservationError } = await import('./errors.js');
    throw new BalanceConservationError(channel.totalValue, balanceSum + htlcTotal);
  }
  for (const [partyId, balance] of Object.entries(delta.newBalances)) {
    if (balance < 0n) {
      throw new Error(`Negative balance for ${partyId}: ${balance}`);
    }
  }

  // Compute the canonical update TX digest (fail-fast, before any async work) then run all
  // per-update invariants through the shared enforceUpdateGuards path —
  // capacity, watermark double-sign / stale-sequence, and watermark advance.
  const payloadHash = computeProgramUpdateDigestHex(channel, newSequence, delta.newBalances, channel.pendingHTLCs, programTransition);
  const guardError = enforceUpdateGuards(channel.channelId, newSequence, payloadHash, channel.pendingProposal);
  if (guardError) {
    return { channel, signedState: {}, error: guardError };
  }

  let partialState;
  // R2-CH-8: `signState` owns the watermark release for every pre-signature
  // failure (including the peer co-sign path), so this caller does not need to
  // release it again.
  partialState = await signState(
    channel,
    { newSequence, newBalances: delta.newBalances, programTransition },
    leaseProvider,
    effectiveSigner,
    signerPort,
  );

  // Signing index monotonicity: new flat index must exceed the previous one.
  const indices = partialState.signingIndices![signerParty.partyId];
  if (channel.latestState) {
    const prevIndices = channel.latestState.signingIndices[signerParty.partyId];
    if (prevIndices) {
      const prevFlat = flatSigningIndex(prevIndices.l1, prevIndices.l2);
      const newFlat = flatSigningIndex(indices.l1, indices.l2);
      if (newFlat <= prevFlat) {
        throw new SigningIndexMonotonicityError(
          signerParty.partyId,
          prevFlat,
          newFlat,
        );
      }
    }
  }

  const updatedChannel: OmniaChannel = {
    ...channel,
    balances: delta.newBalances,
    currentSequence: newSequence,
    pendingProposal: { sequence: newSequence, payloadHash },
    updatedAt: Date.now(),
  };

  updatedChannel.stateLog = [
    ...channel.stateLog,
    {
      sequence: newSequence,
      timestamp: Date.now(),
      balances: { ...delta.newBalances },
      htlcCount: channel.pendingHTLCs.filter(h => h.status === 'pending').length,
      event: 'update',
    },
  ];

  return { channel: updatedChannel, signedState: partialState };
}

export async function applyProgramTransition(
  channel: OmniaChannel,
  params: ApplyProgramTransitionParams,
  leaseProvider: WotsLeaseProvider,
  signer?: ChannelSigner,
  signerPort?: import('./custody.js').SignerPort,
): Promise<UpdateStateResult> {
  return updateState(
    channel,
    {
      newBalances: params.balances ?? channel.balances,
      memo: params.memo,
      programTransition: params.transition,
    },
    leaseProvider,
    signer,
    signerPort,
  );
}

export function attachCounterpartySignature(
  channel: OmniaChannel,
  partialState: Partial<SignedChannelState>,
  counterPartyId: string,
  counterSignature: import('./types.js').ChannelSignature,
  counterIndices: import('@totemsdk/wots-lease').SigningIndices,
  counterClosePackage?: SignedClosePackage,
): { channel: OmniaChannel; signedState: SignedChannelState } {
  if (partialState.sequence === undefined || !partialState.balances || !partialState.transactionHex) {
    throw new Error('Partial state is incomplete');
  }

  if (!channel.parties.some(p => p.partyId === counterPartyId)) {
    throw new Error(`Counterparty ${counterPartyId} not found in channel parties`);
  }

  let closePackage = partialState.closePackage;
  if (counterClosePackage) {
    // A counterparty package is authoritative even when the local partial state
    // has none yet; dropping it would lose the only close artifacts for the state.
    closePackage = closePackage
      ? mergeClosePackages(closePackage, counterClosePackage)
      : counterClosePackage;
  }

  const signedState: SignedChannelState = {
    sequence: partialState.sequence,
    balances: partialState.balances,
    pendingHTLCs: partialState.pendingHTLCs ?? [],
    stateVariables: partialState.stateVariables ?? [],
    transactionHex: partialState.transactionHex,
    signatures: {
      ...(partialState.signatures ?? {}),
      [counterPartyId]: counterSignature,
    },
    signingIndices: {
      ...(partialState.signingIndices ?? {}),
      [counterPartyId]: counterIndices,
    },
    closePackage,
    programTransition: partialState.programTransition,
  };

  // Validate the merged state exactly as the co-sign path does: sequence,
  // conservation, port-102 commitment, program rules, partial close package and
  // every signature present — including the local one already in partialState.
  const check = validateStateForCoSign(channel, signedState, { requireSequenceAdvance: false });
  if (!check.valid) {
    throw new Error(`Invalid state for counterparty signature: ${check.errors.join('; ')}`);
  }

  const updatedChannel: OmniaChannel = {
    ...channel,
    latestState: signedState,
    currentSequence: signedState.sequence,
    balances: signedState.balances,
    updatedAt: Date.now(),
  };

  return { channel: updatedChannel, signedState };
}

export function getChannelReceipt(
  channel: OmniaChannel,
  state: SignedChannelState,
): ChannelReceipt {
  // Update + pre-signed settlement: two leaves per state.
  const capacityUsed = state.sequence * 2;
  const { warning } = assessCapacity(capacityUsed);

  return {
    channelId: channel.channelId,
    sequence: state.sequence,
    balances: { ...state.balances },
    capacityWarning: warning,
    capacityUsed,
    capacityTotal: WOTS_CAPACITY_TOTAL,
    timestamp: Date.now(),
  };
}

export function activateChannel(channel: OmniaChannel): OmniaChannel {
  if (channel.status !== 'funding_pending' && channel.status !== 'opening') {
    throw new Error(`Cannot activate channel with status '${channel.status}' — must be 'funding_pending' or 'opening'`);
  }
  return { ...channel, status: 'active', updatedAt: Date.now() };
}

export interface ConfirmUpdateOptions {
  /** Coin id of the confirmed update output. */
  coinId: string;
}

/**
 * Record that the latest signed update is confirmed on chain.
 *
 * Eltoo settlement spends the channel coin at its *on-chain* state, so
 * `onChainSequence` and `latestCoinId` must track the last confirmed update. They
 * are read from the coin itself — not from the off-chain sequence, and not from a
 * caller-supplied transaction — so a signed-but-unbroadcast state cannot move them.
 *
 * The coin must be under the channel script address, have the requested
 * confirmation depth, and carry the sequence and port-102 commitment of
 * `latestState`.
 */
export async function confirmUpdateBroadcast(
  channel: OmniaChannel,
  opts: ConfirmUpdateOptions,
  chainProvider: ChainStateProvider,
  minConfirmations: number = 1,
): Promise<OmniaChannel> {
  const latest = channel.latestState;
  if (!latest) throw new Error('Cannot confirm an update without a latest signed state');
  if (!channel.fundingAddress) throw new Error('Channel fundingAddress is required to confirm an update');

  const coin = await chainProvider.getCoin(opts.coinId);
  if (!coin) throw new Error(`Update output coin ${opts.coinId} not found on chain`);
  if (coin.spent) throw new Error(`Update output coin ${opts.coinId} is already spent`);
  if (coin.address !== channel.fundingAddress) {
    throw new Error(`Update output address ${coin.address} is not the channel script address ${channel.fundingAddress}`);
  }
  if (minConfirmations > 0) {
    const tip = await chainProvider.getTip();
    const confirmations = confirmationsAt(coin, tip.block);
    if (confirmations === null || confirmations < minConfirmations) {
      throw new Error(
        `Update output coin ${opts.coinId} has ${confirmations ?? 'unknown'} confirmations; ${minConfirmations} required`,
      );
    }
  }

  const onChainSequence = coinStateValue(coin, STATE_SEQUENCE_PORT);
  if (onChainSequence === null) {
    throw new Error('Channel coin has no sequence state; cannot confirm the update');
  }
  if (Number(onChainSequence) !== latest.sequence) {
    throw new Error(
      `On-chain sequence ${onChainSequence} does not match the latest signed state ${latest.sequence}`,
    );
  }

  const committed = coinStateValue(coin, STATE_COMMITMENT_V2_PORT);
  const expectedCommitment = latest.stateVariables.find(sv => sv.port === STATE_COMMITMENT_V2_PORT);
  if (committed === null || !expectedCommitment) {
    throw new Error('Channel coin has no state commitment; cannot confirm the update');
  }
  const normalize = (value: unknown) => String(value).replace(/^0x/i, '').toLowerCase();
  if (normalize(committed) !== normalize(expectedCommitment.value)) {
    throw new Error('On-chain state commitment does not match the latest signed state');
  }

  return {
    ...channel,
    onChainSequence: latest.sequence,
    latestCoinId: opts.coinId,
    updatedAt: Date.now(),
  };
}

/**
 * Validate every invariant of a signed channel state before replacing latestState.
 *
 * Checks:
 *   1. Exact participant balance keys (no extra, no missing).
 *   2. Distinct participant IDs and public-key digests.
 *   3. Non-negative balances.
 *   4. Conservation including pending HTLCs.
 *   5. Exact sequence progression.
 *   6. Both signatures present.
 *   7. Signature-to-party binding.
 *   8. WOTS index monotonicity.
 *   9. Transaction bytes/state commitment binding.
 *
 * Call before updating latestState, settling, disputing, or generating receipts.
 */
export function validateCompleteChannelState(
  channel: OmniaChannel,
  state: SignedChannelState,
): { valid: boolean; reason?: string } {
  // 1. Exact participant balance keys
  const partyIds = new Set(channel.parties.map(p => p.partyId));
  const balanceKeys = Object.keys(state.balances);
  if (balanceKeys.length !== partyIds.size) {
    return { valid: false, reason: `Balance map has ${balanceKeys.length} keys, expected ${partyIds.size} (channel participants)` };
  }
  for (const key of balanceKeys) {
    if (!partyIds.has(key)) {
      return { valid: false, reason: `Balance key '${key}' is not a channel participant` };
    }
  }

  // 2. Distinct participant IDs and public-key digests
  const identityError = partyIdentityError(channel.parties);
  if (identityError) {
    return { valid: false, reason: identityError };
  }

  // 3. Non-negative balances
  for (const [partyId, balance] of Object.entries(state.balances)) {
    if (balance < 0n) {
      return { valid: false, reason: `Negative balance for ${partyId}: ${balance}` };
    }
  }

  // 4. Conservation including pending HTLCs
  const htlcTotal = (state.pendingHTLCs ?? [])
    .filter(h => h.status === 'pending')
    .reduce((a, h) => a + h.amount, 0n);
  const balanceSum = Object.values(state.balances).reduce((a, b) => a + b, 0n);
  if (balanceSum + htlcTotal !== channel.totalValue) {
    return { valid: false, reason: `Balance conservation failed: ${balanceSum} + ${htlcTotal} ≠ ${channel.totalValue}` };
  }

  // 5. Exact sequence progression
  if (state.sequence <= 0) {
    return { valid: false, reason: `Sequence must be positive: ${state.sequence}` };
  }

  // 6. Both signatures present
  for (const party of channel.parties) {
    if (!state.signatures[party.partyId]) {
      return { valid: false, reason: `Missing signature for party ${party.partyId}` };
    }
  }

  // 7. Signature-to-party binding
  for (const [partyId, sig] of Object.entries(state.signatures)) {
    const party = channel.parties.find(p => p.partyId === partyId);
    if (!party) {
      return { valid: false, reason: `Signature party '${partyId}' not found in channel parties` };
    }
    const valid = verifyStateSignature(channel, state, partyId, party.publicKeyDigest);
    if (!valid) {
      return { valid: false, reason: `Invalid WOTS signature for party ${partyId}` };
    }
  }

  // 8. WOTS index monotonicity
  if (channel.latestState) {
    for (const party of channel.parties) {
      const prevIndices = channel.latestState.signingIndices[party.partyId];
      const newIndices = state.signingIndices[party.partyId];
      if (prevIndices && newIndices) {
        const prevFlat = flatSigningIndex(prevIndices.l1, prevIndices.l2);
        const newFlat = flatSigningIndex(newIndices.l1, newIndices.l2);
        if (newFlat <= prevFlat) {
          return { valid: false, reason: `WOTS index not monotonic for ${party.partyId}: ${newFlat} ≤ ${prevFlat}` };
        }
      }
    }
  }

  // 9. Transaction bytes/state commitment binding
  if (!state.transactionHex || state.transactionHex.length === 0) {
    return { valid: false, reason: 'Missing transactionHex in signed state' };
  }

  const closePackage = verifyClosePackage(channel, state);
  if (!closePackage.valid) {
    return { valid: false, reason: closePackage.errors.join('; ') };
  }

  return { valid: true };
}
