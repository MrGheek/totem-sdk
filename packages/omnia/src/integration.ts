/**
 * Integration layer: bridges OmniaSwarm message events to @totemsdk/omnia state machine calls.
 *
 * Message → function mapping:
 *   CHANNEL_PROPOSAL    → acceptChannel(proposal, chainProvider?)
 *   STATE_UPDATE        → verifyState(channel, state) + signState(channel, update, leaseProvider?)
 *   SETTLEMENT_PROPOSAL → proposeSettlement(channel, leaseProvider, opts?) when leaseProvider set
 */

import {
  acceptChannel,
  attachCounterpartySignature,
} from './channel.js';
import {
  verifyState,
  verifyStateForCoSign,
  signState,
  signInitialChannelState,
} from './sign.js';
import { verifyClosePackage } from './close-package.js';
import {
  buildSettlementSigningRequest,
  proposeSettlement,
  signSettlementRequest,
  type SettlementSigningRequest,
} from './settlement.js';
import type {
  OmniaChannel,
  ChannelProposal,
  ChannelParticipant,
  SignedChannelState,
  ChannelSigner,
  SettlementPayload,
} from './types.js';
import type {
  OmniaPeer,
  OmniaMessage,
  OmniaSwarm,
  Unsubscribe,
} from './messaging-types.js';
import { canonicalizeProgramTransition } from './transition.js';
import { bytesToHex, hexToBytes, sha3_256 } from '@totemsdk/core';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type WotsLeaseProviderLike = any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type MinimalChainProvider = any;

export interface CoSignRequest {
  readonly channel: OmniaChannel;
  readonly state: SignedChannelState;
  readonly localPartyId: string;
  readonly peerPubkey?: string;
  readonly localBalanceBefore: bigint;
  readonly localBalanceAfter: bigint;
  readonly addedHtlcIds: readonly string[];
  readonly removedHtlcIds: readonly string[];
}

export interface CoSignDecision {
  readonly allowed: boolean;
  readonly reason?: string;
}

/** Application-supplied consent decision for an inbound peer state. */
export interface CoSignPolicy {
  authorize(request: CoSignRequest): Promise<CoSignDecision> | CoSignDecision;
}

/**
 * Safe default: never co-sign a local balance decrease or the removal of a
 * local pending HTLC. Applications may install a narrower policy that approves
 * specific receive/forward/refund effects.
 */
export const defaultCoSignPolicy: CoSignPolicy = {
  authorize(request) {
    if (request.localBalanceAfter < request.localBalanceBefore) {
      return { allowed: false, reason: 'local balance would decrease' };
    }
    if (request.removedHtlcIds.length > 0) {
      return { allowed: false, reason: 'a pending HTLC would be removed' };
    }
    return { allowed: true };
  },
};

export interface OmniaIntegrationConfig {
  leaseProvider?: WotsLeaseProviderLike;
  signer?: ChannelSigner;
  /**
   * R2-SET-8: policy/custody gate for every inbound signature. A hosted wallet
   * supplies this so peer-driven co-signing (state updates and settlements) is
   * subject to the same spend limits and disclosure gate as local operations.
   * Without it the raw `signer` signs whatever the peer requested.
   */
  signerPort?: import('./custody.js').SignerPort;
  /**
   * This host's settlement address. OMN-129: proposals that record a
   * settlement address for the local party must match it, so an initiator
   * cannot choose where the acceptor's balance is paid.
   */
  localSettlementAddress?: string;
  /**
   * R2-SIGN-1 / OMN-162: require an inbound channel proposal to carry a
   * proposer signature over the canonical proposal payload, verified against
   * the proposer's public key digest. Applies to both the CHANNEL_PROPOSAL and
   * CHANNEL_OPEN_COSIGN paths. Default true; only `false` opts out.
   */
  requireProposerSignature?: boolean;
  chainProvider?: MinimalChainProvider;
  /** Consent policy for inbound peer states. Defaults to defaultCoSignPolicy. */
  coSignPolicy?: CoSignPolicy;
  /**
   * R2-CON-3: the caller's per-channel mutation coordinator. Inbound
   * `STATE_UPDATE` and `SETTLEMENT_PROPOSAL` handlers read the channel, await
   * verification/signing, then write it back; without the same lock the RPC and
   * peer paths hold, two concurrent deliveries can both co-sign a different
   * state at one sequence (an eltoo double-spend). When supplied, every inbound
   * channel mutation runs inside it.
   */
  withChannelLock?: (channelId: string, run: () => Promise<void>) => Promise<void>;
  onChannelAccepted?: (channel: OmniaChannel, peer: OmniaPeer) => void;
  onStateUpdated?: (channel: OmniaChannel, peer: OmniaPeer) => void;
  /**
   * A peer revealed an HTLC preimage in a STATE_UPDATE. Relay wallets use this
   * to fulfil the matching upstream HTLC and continue the backward settlement
   * walk. The callback is observational; the signature already proved the
   * fulfilment.
   */
  onPreimageRevealed?: (event: {
    preimage: string;
    hashlock: string;
    channel: OmniaChannel;
    htlcId?: string;
    peerPubkey: string;
  }) => void | Promise<void>;
  onSettlementProposed?: (payload: unknown, peer: OmniaPeer) => void;
  /**
   * OMN-028 / R2-SET-1: durable replay store for settlement signatures, shared
   * by the co-sign request path and the local `proposeSettlement` path. Keyed by
   * `settlement-sign:<channel>:<sequence>:<digest>` and
   * `settlement-seq:<channel>:<sequence>`. When omitted, an in-memory bounded
   * cache still prevents duplicate leaf use within one process.
   */
  settlementReplayStore?: {
    get<T>(key: string): Promise<T | null> | T | null;
    set<T>(key: string, value: T): Promise<void> | void;
  };
  /**
   * R2-CON-6: conditional (compare-and-set) store used to reserve
   * `(channel, sequence)` for exactly one settlement digest. `@totemsdk/storage`
   * `CasStore.conditionalUpdate` fits; the durable journal/adapters in that
   * package provide it. Without it, conflicting settlements are still serialized
   * inside one process but not across processes or restarts.
   */
  settlementCasStore?: import('@totemsdk/storage').CasStore;
  /**
   * R2-CON-6: require the durable CAS reservation above. When true and no
   * `settlementCasStore` is configured, settlement signing fails closed instead
   * of relying on the in-process lock.
   */
  requireDurableSettlementReplay?: boolean;
  /**
   * Factory coordination messages (FACTORY_PROPOSAL/ACCEPT, FACTORY_CLOSE_*).
   * The host supplies these handlers (it owns the factory SDK + lease bundles);
   * the transport core stays free of factory dependencies.
   */
  onFactoryMessage?: (peer: OmniaPeer, msg: OmniaMessage) => void | Promise<void>;
  /** Virtual-channel coordination messages (VC_PROPOSAL/ACCEPT/FINALIZED). */
  onVcMessage?: (peer: OmniaPeer, msg: OmniaMessage) => void | Promise<void>;
  /** Splice coordination messages (SPLICE_PROPOSAL/ACCEPT/FINALIZED). */
  onSpliceMessage?: (peer: OmniaPeer, msg: OmniaMessage) => void | Promise<void>;
  /** Observe every inbound peer message, before lifecycle dispatch. */
  onPeerMessage?: (peer: OmniaPeer, msg: OmniaMessage) => void;
  /**
   * Test/dev escape hatch: allow a CHANNEL_PROPOSAL whose local/remote parties
   * are not bound to this signer and the authenticated peer. Never enable on a
   * network-facing host. R2-SIGN-1: this does NOT disable the OMN-162 proposer
   * signature requirement (`requireProposerSignature`).
   */
  allowUnverifiedChannelProposal?: boolean;
  /**
   * OMN-061 / EVIDENCE-9: authoritative chain height for validating
   * `pending → timed_out` HTLC transitions. Without it, an inbound state cannot
   * time out an HTLC.
   *
   * Pass a function (optionally async) that reads the tip when the message is
   * handled. A bare number is only correct for a fixed-height test rig: a
   * static height either refuses a real timeout forever or accepts one the
   * chain has not reached.
   */
  chainHeight?:
    | number
    | bigint
    | (() => number | bigint | undefined | Promise<number | bigint | undefined>);
  /**
   * Test/dev: accept a contest delay below the default floor. The script embeds
   * the proposed delay, so settlement is only fast when this is set deliberately.
   */
  allowShortContestDelay?: boolean;
  /**
   * R2-CH-10 / OMN-165: accept a legacy v1 (domain-less) funding script for a
   * *new* proposal. Off by default — a fresh channel must pin its domain — but
   * it must be reachable from the integration so an operator can re-accept an
   * existing v1 channel. Forwarded to `acceptChannel` on both opening paths.
   */
  allowLegacyV1Proposal?: boolean;
}


// ─────────────────────────────────────────────────────────────────────────────
// OMN-048 — inbound state updates are serialized per channel and identical
// retries reuse the reply instead of reserving fresh WOTS leaves.
// ─────────────────────────────────────────────────────────────────────────────
const stateUpdateChain = new WeakMap<object, Map<string, Promise<void>>>();
const stateUpdateReplies = new WeakMap<object, Map<string, unknown>>();

function stateReplyCache(config: OmniaIntegrationConfig): Map<string, unknown> {
  let cache = stateUpdateReplies.get(config);
  if (!cache) {
    cache = new Map();
    stateUpdateReplies.set(config, cache);
  }
  return cache;
}

function withChannelSerialization<T>(
  config: OmniaIntegrationConfig,
  channelId: string,
  fn: () => Promise<T>,
): Promise<T> {
  let chains = stateUpdateChain.get(config);
  if (!chains) {
    chains = new Map();
    stateUpdateChain.set(config, chains);
  }
  const previous = chains.get(channelId) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  chains.set(channelId, run.then(() => undefined, () => undefined));
  return run;
}

/**
 * Identity of an inbound state: the commitment the peer signed. Two messages
 * with the same identity must produce one signature, not two.
 *
 * R2-SIGN-9 / OMN-159: the old key covered the HTLC id, amount, hashlock,
 * timeout and status but omitted `direction` and `htlcAddress`, and compared no
 * party identity at all — so two different states (an offered vs received HTLC,
 * or a different payout address) produced the same key and the second state was
 * answered from the first one's cached reply instead of being verified and
 * co-signed. Every field that is part of the signed commitment is in the key.
 */
function stateRequestKey(channelId: string, state: SignedChannelState): string {
  const htlcs = (Array.isArray(state.pendingHTLCs) ? state.pendingHTLCs : [])
    .map((h) => [
      h.htlcId,
      h.amount.toString(),
      String(h.hashlock).toLowerCase(),
      h.timeoutBlock.toString(),
      h.direction,
      h.status,
      String(h.htlcAddress ?? '').toLowerCase(),
      String(h.senderPublicKeyDigest ?? '').toLowerCase(),
      String(h.recipientPublicKeyDigest ?? '').toLowerCase(),
    ].join(':'))
    .sort();
  const balances = Object.entries(state.balances ?? {}).map(([k, v]) => `${k}:${String(v)}`).sort();
  const stateVariables = [...(state.stateVariables ?? [])]
    .map((v) => `${v.port}:${v.type}:${String(v.value)}:${v.scale ?? 0}`)
    .sort();
  // Party identity: which parties signed this state (and from which leaf).
  const signers = Object.keys(state.signatures ?? {}).sort();
  const signingIndices = Object.entries(state.signingIndices ?? {})
    .map(([partyId, indices]) => `${partyId}:${indices?.addressIndex}:${indices?.l1}:${indices?.l2}`)
    .sort();
  const commitment = bytesToHex(sha3_256(new TextEncoder().encode([
    channelId,
    String(state.sequence),
    balances.join(','),
    stateVariables.join(','),
    htlcs.join(','),
    signers.join(','),
    signingIndices.join(','),
    JSON.stringify(state.programTransition ?? null, (_key, value) => (typeof value === 'bigint' ? `${value.toString()}n` : value)),
  ].join('|'))));
  return `${channelId}:${state.sequence}:${commitment}`;
}

export type ChannelStore = Map<string, OmniaChannel>;

export function buildProgramTransitionStateUpdateMessage(
  channel: OmniaChannel,
  signedState: Partial<SignedChannelState>,
  nonce: number,
): OmniaMessage {
  return {
    type: 'STATE_UPDATE',
    channelId: channel.channelId,
    nonce,
    version: 1,
    payload: {
      ...signedState,
      programTransition: canonicalizeProgramTransition(signedState.programTransition),
    },
  };
}

export async function sendProgramTransitionStateUpdate(
  peer: OmniaPeer,
  channel: OmniaChannel,
  signedState: Partial<SignedChannelState>,
  nonce: number,
): Promise<void> {
  await peer.sendMessage(buildProgramTransitionStateUpdateMessage(channel, signedState, nonce));
}

/**
 * Wire an OmniaSwarm to @totemsdk/omnia function calls for the full channel lifecycle.
 */
export function createOmniaIntegration(
  swarm: OmniaSwarm,
  store: ChannelStore,
  config: OmniaIntegrationConfig = {},
): Unsubscribe {
  const boundPeers = new Set<OmniaPeer>();

  // R2-CON-3: one place to honour the caller's per-channel lock.
  const locked = (channelId: string, run: () => Promise<void>): Promise<void> =>
    config.withChannelLock ? config.withChannelLock(channelId, run) : run();

  const FACTORY_TYPES = new Set<OmniaMessage['type']>([
    'FACTORY_PROPOSAL', 'FACTORY_ACCEPT', 'FACTORY_FUNDING_REQUEST',
    'FACTORY_FUNDING_RESPONSE', 'FACTORY_CLOSE_PROPOSAL',
    'FACTORY_CLOSE_ACCEPT', 'FACTORY_FINALIZED', 'FACTORY_CLOSE_FINALIZED',
  ]);
  const VC_TYPES = new Set<OmniaMessage['type']>([
    'VC_PROPOSAL', 'VC_ACCEPT', 'VC_FINALIZED',
  ]);
  const SPLICE_TYPES = new Set<OmniaMessage['type']>([
    'SPLICE_PROPOSAL', 'SPLICE_ACCEPT', 'SPLICE_FINALIZED',
  ]);

  const unsubListen = swarm.listenForChannels(
    (peer: OmniaPeer, msg: OmniaMessage) => {
      config.onPeerMessage?.(peer, msg);
      // Bind every peer on first contact, not only CHANNEL_PROPOSAL. Virtual
      // channels and factory openings arrive on peers that may never send a
      // CHANNEL_PROPOSAL, and their later STATE_UPDATEs must still be handled.
      const firstContact = !boundPeers.has(peer);
      if (firstContact) {
        boundPeers.add(peer);
        bindPeerIntegration(peer, store, config, { routeChannelProposal: false });
      }
      // The listener and the per-peer handler are separate subscriptions. The
      // first STATE_UPDATE on a newly-bound peer would otherwise be consumed by
      // this listener before the handler exists, so dispatch that one directly.
      if (firstContact && msg.type === 'STATE_UPDATE') {
        void locked(msg.channelId, () => _handleStateUpdate(peer, msg, store, config));
        return;
      }
      if (firstContact && msg.type === 'SETTLEMENT_PROPOSAL') {
        void locked(msg.channelId, () => _handleSettlementProposal(peer, msg, store, config));
        return;
      }
      if (msg.type === 'CHANNEL_PROPOSAL') {
        _handleChannelProposal(peer, msg, store, config, false);
        return;
      }
      if (msg.type === 'CHANNEL_OPEN_COSIGN') {
        void _handleChannelOpenCosign(peer, msg, store, config);
        return;
      }
      if (FACTORY_TYPES.has(msg.type)) {
        void config.onFactoryMessage?.(peer, msg);
        return;
      }
      if (VC_TYPES.has(msg.type)) {
        void config.onVcMessage?.(peer, msg);
        return;
      }
      if (SPLICE_TYPES.has(msg.type)) {
        void config.onSpliceMessage?.(peer, msg);
      }
    },
  );

  return () => {
    boundPeers.clear();
    unsubListen();
  };
}

export interface BindPeerOptions {
  routeChannelProposal?: boolean;
}

/**
 * Register a per-peer message handler on an already-connected peer.
 */
export function bindPeerIntegration(
  peer: OmniaPeer,
  store: ChannelStore,
  config: OmniaIntegrationConfig = {},
  { routeChannelProposal = true }: BindPeerOptions = {},
): Unsubscribe {
  return peer.onMessage((msg: OmniaMessage) => {
    switch (msg.type) {
      case 'CHANNEL_PROPOSAL':
        if (!routeChannelProposal) break;
        _handleChannelProposal(peer, msg, store, config, false);
        break;
      case 'CHANNEL_OPEN_COSIGN':
        _handleChannelOpenCosign(peer, msg, store, config).catch(() => {
          _sendError(peer, msg.channelId, msg.nonce, 'CHANNEL_OPEN_COSIGN handler failed');
        });
        break;
      case 'STATE_UPDATE':
        (config.withChannelLock
          ? config.withChannelLock(msg.channelId, () => _handleStateUpdate(peer, msg, store, config))
          : _handleStateUpdate(peer, msg, store, config)).catch(() => {
          _sendError(peer, msg.channelId, msg.nonce, 'STATE_UPDATE handler failed');
        });
        break;
      case 'SETTLEMENT_PROPOSAL':
        (config.withChannelLock
          ? config.withChannelLock(msg.channelId, () => _handleSettlementProposal(peer, msg, store, config))
          : _handleSettlementProposal(peer, msg, store, config)).catch(() => {
          _sendError(peer, msg.channelId, msg.nonce, 'SETTLEMENT_PROPOSAL handler failed');
        });
        break;
      default:
        break;
    }
  });
}

// ── Private handlers ──────────────────────────────────────────────────────────

function _sendReply(
  peer: OmniaPeer,
  type: 'CHANNEL_OPEN_COSIGN_REPLY',
  channelId: string,
  nonce: number,
  payload: unknown,
): void {
  peer.sendMessage({ type, channelId, nonce, payload }).catch(() => { /* best-effort */ });
}

/**
 * OMN-098: co-sign the initial sequence-0 state before the initiator broadcasts
 * funding. The acceptor needs no on-chain coin: the proposal and script are
 * validated, the initiator's partial state is merged, and the full state must
 * carry a verified close package before it is stored or acknowledged.
 */
async function _handleChannelOpenCosign(
  peer: OmniaPeer,
  msg: OmniaMessage,
  store: ChannelStore,
  config: OmniaIntegrationConfig,
): Promise<void> {
  try {
    const payload = msg.payload as {
      proposal?: ChannelProposal;
      partial?: Partial<SignedChannelState>;
    } | undefined;
    if (!payload?.proposal || !payload.partial) {
      throw new Error('CHANNEL_OPEN_COSIGN requires a proposal and a partial initial state');
    }
    if (!config.signer || !config.leaseProvider) {
      throw new Error('initial-state co-sign requires a local signer and lease provider');
    }
    const proposal = payload.proposal;
    // No chain provider: funding has not been broadcast by design.
    const channel = await acceptChannel(proposal, undefined, 0, {
      localPublicKeyDigest: config.signer.publicKeyDigest,
      ...(config.localSettlementAddress !== undefined
        ? { localSettlementAddress: config.localSettlementAddress }
        : {}),
      requireProposerSignature: config.requireProposerSignature ?? true,
      remoteTransportPubkey: peer.pubkey,
      allowShortContestDelay: config.allowShortContestDelay
        ?? process.env.OMNIA_ALLOW_SHORT_CONTEST_DELAY === '1',
      ...(config.allowLegacyV1Proposal !== undefined
        ? { allowLegacyV1Proposal: config.allowLegacyV1Proposal }
        : {}),
    });
    const initiator = proposal.localParty;
    const partial = payload.partial;
    const initiatorSignature = partial.signatures?.[initiator.partyId];
    const initiatorIndices = partial.signingIndices?.[initiator.partyId];
    if (!initiatorSignature || !initiatorIndices || !partial.closePackage) {
      throw new Error('initiator partial state is missing its signature, indices or close package');
    }

    const withSigner: OmniaChannel = { ...channel, localSigner: config.signer };
    const localPartial = await signInitialChannelState(
      withSigner,
      config.leaseProvider,
      config.signer,
      config.signerPort,
    );
    const merged = attachCounterpartySignature(
      withSigner,
      localPartial,
      initiator.partyId,
      initiatorSignature,
      initiatorIndices,
      partial.closePackage,
    );
    const check = verifyClosePackage(merged.channel, merged.signedState);
    if (!check.valid) {
      throw new Error(`initial state close package is invalid: ${check.errors.join('; ')}`);
    }
    // OMN-099: the acceptor has accepted this opening by co-signing the initial
    // state, so record the peer acceptance that activation requires. Without it
    // the acceptor stays `funding_pending` forever, because it never receives an
    // ACK of its own (it sends one).
    store.set(merged.channel.channelId, {
      ...merged.channel,
      peerAcceptedAt: merged.channel.peerAcceptedAt ?? Date.now(),
    });
    _sendReply(peer, 'CHANNEL_OPEN_COSIGN_REPLY', channel.channelId, msg.nonce, { partial: localPartial });
  } catch (err) {
    if (process.env.OMNIA_DEBUG) {
      console.error('[omnia-integration] initial-state co-sign rejected:', err instanceof Error ? err.message : String(err));
    }
    _sendError(peer, msg.channelId, msg.nonce, `initial-state co-sign failed: ${String(err)}`);
  }
}


/** OMN-040: exact allocation comparison for idempotent opening replays. */
function sameAllocation(
  actual: Record<string, bigint> | undefined,
  expected: Record<string, bigint>,
): boolean {
  if (!actual) return false;
  const actualKeys = Object.keys(actual).sort();
  const expectedKeys = Object.keys(expected).sort();
  if (actualKeys.length !== expectedKeys.length) return false;
  return expectedKeys.every((key, index) =>
    actualKeys[index] === key && actual[key] === expected[key]);
}

function sameHex(left: string | undefined, right: string | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return left.replace(/^0x/i, '').toLowerCase() === right.replace(/^0x/i, '').toLowerCase();
}

/**
 * R2-CH-7: party identity is part of the opening terms.
 *
 * The idempotent-replay comparison checked amounts, script, coin and token but
 * not the parties' transport identity, so a replayed CHANNEL_PROPOSAL for an
 * existing channel could swap `transportPubkey` (or the settlement address) and
 * still be accepted as "the same terms" — re-binding the local integration to a
 * different transport identity. Every identity field that
 * `channelProposalDigest()` signs is compared here.
 */
function sameParticipant(actual: ChannelParticipant | undefined, proposed: ChannelParticipant): boolean {
  if (!actual) return false;
  return actual.partyId === proposed.partyId
    && sameHex(actual.publicKeyDigest, proposed.publicKeyDigest)
    && actual.addressIndex === proposed.addressIndex
    && sameHex(actual.settlementAddress, proposed.settlementAddress)
    && sameHex(actual.transportPubkey, proposed.transportPubkey);
}

async function _handleChannelProposal(
  peer: OmniaPeer,
  msg: OmniaMessage,
  store: ChannelStore,
  config: OmniaIntegrationConfig,
  bindPeer: boolean,
): Promise<void> {
  // R2-CON-10: the existing-channel check and the store write are separated by
  // `await acceptChannel(...)`. Two concurrent proposals for one id both saw an
  // empty store and both opened the channel; the second overwrote the first.
  // Serialize the whole decision per channel id.
  const proposedId = (msg.payload as { channelId?: unknown } | undefined)?.channelId;
  const lockKey = typeof proposedId === 'string' && proposedId.length > 0 ? proposedId : msg.channelId;
  return withChannelSerialization(config, lockKey, () => _handleChannelProposalLocked(peer, msg, store, config, bindPeer));
}

async function _handleChannelProposalLocked(
  peer: OmniaPeer,
  msg: OmniaMessage,
  store: ChannelStore,
  config: OmniaIntegrationConfig,
  bindPeer: boolean,
): Promise<void> {
  try {
    const proposal = msg.payload as ChannelProposal;
    const enforcing = Boolean(config.signer || config.leaseProvider)
      && config.allowUnverifiedChannelProposal !== true;
    if (enforcing && (!proposal.localParty || !proposal.remoteParty || !config.signer?.publicKeyDigest)) {
      throw new Error('Proposal cannot be bound: local signing identity is missing');
    }
    const existing = store.get(proposal.channelId);
    if (existing) {
      // OMN-040: an opening proposal is never authority to reset an existing
      // channel. Accept an exact duplicate as a retry; reject changed terms.
      const localPartyId = proposal.localParty.partyId;
      const remotePartyId = proposal.remoteParty.partyId;
      const proposedAllocation: Record<string, bigint> = {
        [localPartyId]: proposal.localAmount,
        [remotePartyId]: proposal.remoteAmount,
      };
      const originalAllocation = existing.openingBalances
        ?? (existing.currentSequence === 0 ? existing.balances : existing.stateLog.find((entry) => entry.event === 'open')?.balances);
      const sameParties = existing.parties.length === 2
        && sameParticipant(existing.parties.find((party) => party.partyId === localPartyId), proposal.localParty)
        && sameParticipant(existing.parties.find((party) => party.partyId === remotePartyId), proposal.remoteParty);
      const sameTerms = sameParties
        && existing.fundingCoinId === proposal.fundingCoinId
        && existing.fundingScript === proposal.fundingScript
        && existing.tokenId === proposal.tokenId
        && (proposal.tokenScale ?? 0) === (existing.tokenScale ?? 0)
        && existing.totalValue === proposedAllocation[localPartyId] + proposedAllocation[remotePartyId]
        && sameAllocation(originalAllocation, proposedAllocation);
      if (!sameTerms) {
        throw new Error('CHANNEL_PROPOSAL would replace an existing channel with different opening terms');
      }
      if (bindPeer) bindPeerIntegration(peer, store, config);
      _sendAck(peer, existing.channelId, msg.nonce);
      config.onChannelAccepted?.(existing, peer);
      return;
    }
    if (process.env.OMNIA_DEBUG) {
      console.error('[omnia-integration] acceptChannel start', proposal.channelId, 'coin', proposal.fundingCoinId);
    }
    const channel = await acceptChannel(proposal, config.chainProvider, 1, {
      localPublicKeyDigest: enforcing ? config.signer?.publicKeyDigest : undefined,
      ...(enforcing && config.localSettlementAddress !== undefined
        ? { localSettlementAddress: config.localSettlementAddress }
        : {}),
      // `peer.pubkey` is the authenticated transport identity of the proposer.
      remoteTransportPubkey: enforcing ? peer.pubkey : undefined,
      requireChainProvider: enforcing,
      // R2-SIGN-1: OMN-162's proposer-signature rule has to cover this, the main
      // inbound CHANNEL_PROPOSAL path, not only CHANNEL_OPEN_COSIGN. Without it
      // the proposal is authorised purely by the party digests it carries, so
      // anyone who can reach the transport can open a channel in a victim's name
      // (and, because the acceptor later funds/settles it, redirect value). The
      // transport identity is not a substitute: the relay is untrusted and the
      // signature is the only proof that the proposer key agreed to these exact
      // terms (amounts, script, funding coin, settlement addresses). Default on;
      // `requireProposerSignature: false` is the only way to opt out, and
      // `allowUnverifiedChannelProposal` deliberately does not weaken this.
      requireProposerSignature: config.requireProposerSignature ?? true,
      allowShortContestDelay: config.allowShortContestDelay
        ?? process.env.OMNIA_ALLOW_SHORT_CONTEST_DELAY === '1',
      // R2-CH-10: OMN-165's legacy opt-in must be reachable from the inbound
      // integration, not only from a direct `acceptChannel` call.
      ...(config.allowLegacyV1Proposal !== undefined
        ? { allowLegacyV1Proposal: config.allowLegacyV1Proposal }
        : {}),
    });
    if (process.env.OMNIA_DEBUG) {
      console.error('[omnia-integration] acceptChannel done', proposal.channelId, channel.status);
    }
    // OMN-099: the acceptor accepted this proposal, which is the peer
    // acceptance activation requires. Depth is still checked on read.
    store.set(channel.channelId, {
      ...channel,
      peerAcceptedAt: channel.peerAcceptedAt ?? Date.now(),
    });

    if (bindPeer) {
      bindPeerIntegration(peer, store, config);
    }

    _sendAck(peer, channel.channelId, msg.nonce);
    config.onChannelAccepted?.(channel, peer);
  } catch (err) {
    // Diagnostics are opt-in: a library must not write to stderr for every
    // rejected proposal, and an untrusted peer can spam this path.
    if (process.env.OMNIA_DEBUG) {
      console.error(
        '[omnia-integration] channel proposal rejected:',
        err instanceof Error ? (err.stack ?? err.message) : String(err),
      );
    }
    _sendError(
      peer,
      msg.channelId,
      msg.nonce,
      `acceptChannel failed: ${String(err)}`,
    );
  }
}

async function _handleStateUpdate(
  peer: OmniaPeer,
  msg: OmniaMessage,
  store: ChannelStore,
  config: OmniaIntegrationConfig,
): Promise<void> {
  // R2-SIGN-7 / R2-CON-7: the channel snapshot, the verification against it,
  // the consent decision and the signing must all happen under one per-channel
  // critical section. Previously the store read, `verifyStateForCoSign` and the
  // policy ran before the serialization gate, so two concurrent deliveries both
  // verified against the *same* pre-update snapshot and then both signed — either
  // two co-signatures for one sequence (eltoo double-spend) or a WOTS leaf burned
  // on a state the guard then rejected. The reply-cache lookup has to be inside
  // the section too, otherwise two identical deliveries both miss the cache and
  // each reserve a fresh pair of leaves.
  return withChannelSerialization(config, msg.channelId, () =>
    _handleStateUpdateSerialized(peer, msg, store, config));
}

async function _handleStateUpdateSerialized(
  peer: OmniaPeer,
  msg: OmniaMessage,
  store: ChannelStore,
  config: OmniaIntegrationConfig,
): Promise<void> {
  const channel = store.get(msg.channelId);
  if (!channel) {
    _sendError(peer, msg.channelId, msg.nonce, `Unknown channel: ${msg.channelId}`);
    return;
  }

  const signedState = msg.payload as SignedChannelState;
  signedState.programTransition = canonicalizeProgramTransition(signedState.programTransition);

  // OMN-048: an identical retry gets the recorded reply; it must not reserve a
  // second pair of WOTS leaves for the same sequence and commitment.
  const requestKey = stateRequestKey(msg.channelId, signedState);
  const cachedReply = stateReplyCache(config).get(requestKey);
  if (cachedReply) {
    await peer.sendMessage({
      type: 'ACK',
      channelId: msg.channelId,
      nonce: msg.nonce,
      payload: cachedReply,
    });
    return;
  }
  // STATE_UPDATE may carry new pending HTLCs that the receiver does not have yet.
  // Apply them to the working channel before verification/signing so the co-sign
  // commitment matches the sender's payload.
  const channelForState: OmniaChannel = signedState.pendingHTLCs
    ? { ...channel, pendingHTLCs: signedState.pendingHTLCs }
    : channel;
  // OMN-038: verify against the PERSISTED channel, never the proposed state.
  // The proposed HTLC set is only used for digest/signature construction; using
  // it for verification would compare changed HTLC terms with themselves.
  // OMN-061: a terminal HTLC transition needs the preimage (fulfilled) or the
  // authoritative height (timed out); both travel with the message.
  const revealedPreimage = (signedState as unknown as { preimage?: unknown }).preimage;
  // EVIDENCE-9: read the tip at message time. A static height would either
  // pin the receiver to a block it can never reach or let a peer claim a
  // timeout the chain has not reached.
  const resolvedChainHeight = typeof config.chainHeight === 'function'
    ? await config.chainHeight()
    : config.chainHeight;
  const verifyOptions = {
    ...(typeof revealedPreimage === 'string' || revealedPreimage instanceof Uint8Array
      ? { preimage: revealedPreimage }
      : {}),
    ...(resolvedChainHeight !== undefined ? { chainHeight: resolvedChainHeight } : {}),
  };
  const result = config.leaseProvider
    ? await verifyStateForCoSign(channel, signedState, verifyOptions)
    : await verifyState(channel, signedState, verifyOptions);
  if (!result.valid) {
    if (process.env.OMNIA_DEBUG) console.error('[integration] STATE_UPDATE invalid', msg.channelId, result.errors);
    _sendError(
      peer,
      msg.channelId,
      msg.nonce,
      `STATE_UPDATE verification failed: ${result.errors.join('; ')}`,
    );
    return;
  }

  const localDigest = config.signer?.publicKeyDigest ?? channel.localSigner?.publicKeyDigest;
  const localParty = localDigest
    ? channel.parties.find(p => p.publicKeyDigest === localDigest)
    : undefined;
  if (config.leaseProvider && localParty) {
    const previousIds = new Set(channel.pendingHTLCs.map(h => h.htlcId));
    const nextIds = new Set(signedState.pendingHTLCs.map(h => h.htlcId));
    const addedHtlcIds = [...nextIds].filter(id => !previousIds.has(id));
    const removedHtlcIds = [...previousIds].filter(id => !nextIds.has(id));
    const decision = await (config.coSignPolicy ?? defaultCoSignPolicy).authorize({
      channel,
      state: signedState,
      localPartyId: localParty.partyId,
      peerPubkey: peer.pubkey,
      localBalanceBefore: channel.balances[localParty.partyId] ?? 0n,
      localBalanceAfter: signedState.balances[localParty.partyId] ?? 0n,
      addedHtlcIds,
      removedHtlcIds,
    });
    if (!decision.allowed) {
      _sendError(peer, msg.channelId, msg.nonce, `co-sign denied: ${decision.reason ?? 'policy'}`);
      return;
    }
  }

  if (config.leaseProvider) {
    try {
      const partialState = await signState(
        channelForState,
        {
          newSequence: signedState.sequence,
          newBalances: signedState.balances,
          programTransition: signedState.programTransition,
        },
        config.leaseProvider,
        config.signer,
        config.signerPort,
      );
      let mergedChannel: OmniaChannel | undefined;
      const remotePartyId = Object.keys(signedState.signatures ?? {})[0];
      if (remotePartyId && partialState.signatures && partialState.signingIndices) {
        const localPartyId = Object.keys(partialState.signatures)[0];
        if (localPartyId) {
          const merged = attachCounterpartySignature(
            channelForState,
            partialState,
            remotePartyId,
            signedState.signatures[remotePartyId],
            signedState.signingIndices[remotePartyId],
            signedState.closePackage,
          );
          mergedChannel = merged.channel;
        }
      }
      // OMN-039: persist the merged state BEFORE acknowledging it. A crash
      // between signing and persistence used to leave the peer holding a
      // signature our store had forgotten.
      const nextChannel: OmniaChannel = mergedChannel ?? {
        ...channelForState,
        latestState: signedState,
        currentSequence: signedState.sequence,
        balances: signedState.balances,
        updatedAt: Date.now(),
      };
      store.set(msg.channelId, nextChannel);
      const ackPayload = {
        ok: true,
        partialState,
        counterpartyPartialState: partialState,
        counterpartyClosePackage: partialState.closePackage,
      };
      stateReplyCache(config).set(requestKey, ackPayload);
      await peer.sendMessage({
        type: 'ACK',
        channelId: msg.channelId,
        nonce: msg.nonce,
        payload: ackPayload,
      });
      if (process.env.OMNIA_DEBUG) console.error('[integration] STATE_UPDATE merged', msg.channelId, nextChannel.currentSequence, nextChannel.pendingHTLCs.length);
      config.onStateUpdated?.(nextChannel, peer);
      const revealed = (signedState as unknown as { preimage?: unknown }).preimage;
      if (typeof revealed === 'string' && /^(0x)?[0-9a-fA-F]{64}$/.test(revealed)) {
        const normalized = '0x' + revealed.replace(/^0x/i, '').toLowerCase();
        const hashlock = '0x' + bytesToHex(sha3_256(hexToBytes(normalized)));
        const htlc = nextChannel.pendingHTLCs.find(
          (h) => h.hashlock.toLowerCase() === hashlock && h.status === 'pending',
        );
        void config.onPreimageRevealed?.({
          preimage: normalized,
          hashlock,
          channel: nextChannel,
          ...(htlc ? { htlcId: htlc.htlcId } : {}),
          peerPubkey: peer.pubkey,
        });
      }
      return;
    } catch (err) {
      _sendError(peer, msg.channelId, msg.nonce, `signState failed: ${String(err)}`);
      return;
    }
  }

  const updatedChannel: OmniaChannel = {
    ...channelForState,
    latestState: signedState,
    currentSequence: signedState.sequence,
    balances: signedState.balances,
    updatedAt: Date.now(),
  };
  store.set(msg.channelId, updatedChannel);
  _sendAck(peer, msg.channelId, msg.nonce);
  config.onStateUpdated?.(updatedChannel, peer);
}

interface SettlementSignResponse {
  ok: true;
  signRequest: true;
  partyId: string;
  signature: string;
  indices: unknown;
}

/** R2-SET-1: ACK payload of the `proposeSettlement` (proposal) path. */
interface SettlementProposalResponse {
  ok: true;
  settlementPayload: SettlementPayload;
  partialState: Partial<SignedChannelState>;
}

type SettlementResponse = SettlementSignResponse | SettlementProposalResponse;

/**
 * R2-SET-1: a durable replay entry records which path produced the signature so
 * a cached reply is only replayed to the same kind of request. The two ACK
 * shapes are not interchangeable.
 */
interface SettlementReplayRecord {
  readonly kind: 'sign-request' | 'proposal';
  readonly response: SettlementResponse;
}

const settlementReplayByConfig = new WeakMap<object, Map<string, SettlementReplayRecord>>();
const settlementSequenceByConfig = new WeakMap<object, Map<string, string>>();
const SETTLEMENT_REPLAY_LIMIT = 256;

function settlementReplay(config: OmniaIntegrationConfig): Map<string, SettlementReplayRecord> {
  let cache = settlementReplayByConfig.get(config);
  if (!cache) {
    cache = new Map();
    settlementReplayByConfig.set(config, cache);
  }
  return cache;
}

function settlementSequences(config: OmniaIntegrationConfig): Map<string, string> {
  let cache = settlementSequenceByConfig.get(config);
  if (!cache) {
    cache = new Map();
    settlementSequenceByConfig.set(config, cache);
  }
  return cache;
}

/**
 * R2-SET-1: canonical form of a settlement digest for replay keys. Without it a
 * peer can present the identical settlement as `AABB…`, `aabb…` (or with and
 * without the `0x` prefix) and get a second signature at the same sequence.
 * The `0x`-prefixed lower-case form is what `buildSettlementSigningRequest()`
 * emits, so it keeps existing durable keys valid.
 */
function canonicalSettlementDigest(value: unknown): string {
  return '0x' + String(value ?? '').replace(/^0x/i, '').toLowerCase();
}

/** Decode a durable entry, accepting the pre-R2-SET-1 untagged shape. */
function decodeSettlementReplayRecord(value: unknown): SettlementReplayRecord | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as { kind?: unknown; response?: unknown };
  if (record.kind === 'sign-request' || record.kind === 'proposal') {
    return record.response ? (value as SettlementReplayRecord) : null;
  }
  // Entries written before R2-SET-1 are bare co-signature replies.
  if ((value as { signRequest?: unknown }).signRequest === true) {
    return { kind: 'sign-request', response: value as SettlementSignResponse };
  }
  return null;
}

function rememberSettlement(
  config: OmniaIntegrationConfig,
  signKey: string,
  seqKey: string,
  digest: string,
  kind: SettlementReplayRecord['kind'],
  response: SettlementResponse,
): void {
  const cache = settlementReplay(config);
  cache.set(signKey, { kind, response });
  while (cache.size > SETTLEMENT_REPLAY_LIMIT) {
    const first = cache.keys().next().value;
    if (first === undefined) break;
    cache.delete(first);
  }
  settlementSequences(config).set(seqKey, digest);
}

/**
 * R2-SET-1: the single replay guard used by BOTH settlement signing paths.
 *
 * OMN-028 only guarded the `signRequest` co-sign branch. The fallback branch
 * calls `proposeSettlement()`, which burns a WOTS leaf with purpose
 * `settlement-seq-<sequence>`: replaying one SETTLEMENT_PROPOSAL therefore
 * produced two signatures at one sequence (two leaves gone, two equally
 * authoritative settlements for the same state). Both paths now share this
 * lookup, the same `settlement-sign:<channel>:<seq>:<digest>` /
 * `settlement-seq:<channel>:<seq>` keys, the same durable store, and the same
 * bounded in-memory cache, so a duplicate is answered from the record instead
 * of signing again and a different settlement at a used sequence is refused.
 */
async function loadSettlementReplay(
  config: OmniaIntegrationConfig,
  signKey: string,
  seqKey: string,
  digest: string,
): Promise<SettlementReplayRecord | null> {
  const store = config.settlementReplayStore;
  const durable = store ? await store.get<unknown>(`settlement-sign:${signKey}`) : null;
  const record = decodeSettlementReplayRecord(durable) ?? settlementReplay(config).get(signKey) ?? null;
  const durableSeq = store ? await store.get<string>(`settlement-seq:${seqKey}`) : null;
  const priorDigest = durableSeq ?? settlementSequences(config).get(seqKey);
  // A used sequence can never carry a second, different settlement: that would
  // be two valid closes for one channel state.
  if (priorDigest !== undefined && canonicalSettlementDigest(priorDigest) !== digest) {
    throw new Error('conflicting settlement request for the same channel and sequence');
  }
  return record;
}

async function _handleSettlementProposal(
  peer: OmniaPeer,
  msg: OmniaMessage,
  store: ChannelStore,
  config: OmniaIntegrationConfig,
): Promise<void> {
  if (!config.leaseProvider) {
    config.onSettlementProposed?.(msg.payload, peer);
    _sendAck(peer, msg.channelId, msg.nonce);
    return;
  }
  if (!store.get(msg.channelId)) {
    _sendError(peer, msg.channelId, msg.nonce, `Unknown channel: ${msg.channelId}`);
    return;
  }
  // R2-CON-6: the replay check, the sequence reservation and the signature were
  // separate steps, so two conflicting settlements at one sequence could both
  // pass the check and both be co-signed (two valid closes for one state). The
  // whole decision runs under one per-channel lock, and the sequence is reserved
  // with a compare-and-set write before the signer is invoked.
  return withChannelSerialization(config, `settlement:${msg.channelId}`, () =>
    _handleSettlementProposalLocked(peer, msg, store, config));
}

/**
 * R2-CON-6: atomically claim `(channel, sequence)` for one settlement digest.
 *
 * The in-process lock above already prevents a concurrent double-sign inside one
 * process. Cross-process (or cross-restart) atomicity needs a conditional store:
 * `CasStore.conditionalUpdate` applies the claim only if the sequence is unused
 * or already carries the same digest. When a durable guarantee is required and no
 * CAS store is configured the request fails closed rather than signing.
 */
async function reserveSettlementSequence(
  config: OmniaIntegrationConfig,
  seqKey: string,
  digest: string,
): Promise<void> {
  const store = config.settlementCasStore;
  if (!store) {
    if (config.requireDurableSettlementReplay) {
      throw new Error(
        'settlement signing requires a durable conditional (CAS) store; '
        + 'configure settlementCasStore or drop requireDurableSettlementReplay',
      );
    }
    return;
  }
  const result = await store.conditionalUpdate<{ digest: string }>(
    `omnia:settlement-seq:${seqKey}`,
    (current) => {
      if (current === null || canonicalSettlementDigest(current.digest) === digest) {
        return { next: { digest } };
      }
      return { abort: 'conflicting settlement for the same channel and sequence' };
    },
  );
  if (!result.applied) {
    throw new Error('conflicting settlement request for the same channel and sequence');
  }
}

async function _handleSettlementProposalLocked(
  peer: OmniaPeer,
  msg: OmniaMessage,
  store: ChannelStore,
  config: OmniaIntegrationConfig,
): Promise<void> {
  const channel = store.get(msg.channelId);

  if (channel) {
    const payload = msg.payload as Partial<SettlementSigningRequest> & { signRequest?: boolean };
    // Cooperative close: the initiator asks us to co-sign a specific settlement
    // draft (both signatures are required by the eltoo MULTISIG(2 …) branch).
    // We sign and ACK; the initiator broadcasts.
    if (payload?.signRequest === true && typeof payload.settlementTxHex === 'string') {
      const digest = canonicalSettlementDigest((payload as { digestHex?: unknown }).digestHex);
      const seqKey = `${msg.channelId}:${String((payload as { sequence?: unknown }).sequence)}`;
      const signKey = `${seqKey}:${digest}`;
      try {
        // OMN-028 (shared with R2-SET-1): an identical request reuses the
        // existing co-signature; a different settlement for the same
        // channel+sequence is a conflict.
        const cached = await loadSettlementReplay(config, signKey, seqKey, digest);
        if (cached) {
          if (cached.kind !== 'sign-request') {
            // R2-SET-1: the same settlement digest was already signed by the
            // proposal path at this sequence. Re-signing here would spend a
            // second WOTS leaf for one settlement, so fail closed.
            throw new Error(
              'settlement for this channel and sequence was already signed by a settlement proposal',
            );
          }
          await peer.sendMessage({
            type: 'ACK',
            channelId: msg.channelId,
            nonce: msg.nonce,
            payload: cached.response,
          });
          return;
        }

        // R2-CON-6: claim the sequence before spending a leaf. Two conflicting
        // settlements at one sequence would otherwise both be signed.
        await reserveSettlementSequence(config, seqKey, digest);

        const coSig = await signSettlementRequest(
          channel,
          payload as SettlementSigningRequest,
          config.leaseProvider,
          config.signer,
          // R2-SET-8: the peer-driven settlement co-sign must pass through the
          // configured SignerPort policy/custody gate.
          config.signerPort,
        );
        const signatureHex = Array.from(coSig.signature)
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
        const response: SettlementSignResponse = {
          ok: true,
          signRequest: true,
          partyId: coSig.partyId,
          signature: '0x' + signatureHex,
          indices: coSig.indices,
        };
        rememberSettlement(config, signKey, seqKey, digest, 'sign-request', response);
        if (config.settlementReplayStore) {
          await config.settlementReplayStore.set<unknown>(
            `settlement-sign:${signKey}`,
            { kind: 'sign-request', response } satisfies SettlementReplayRecord,
          );
          await config.settlementReplayStore.set(`settlement-seq:${seqKey}`, digest);
        }
        await peer.sendMessage({
          type: 'ACK',
          channelId: msg.channelId,
          nonce: msg.nonce,
          payload: response,
        });
      } catch (err) {
        _sendError(peer, msg.channelId, msg.nonce, `signSettlementRequest failed: ${String(err)}`);
      }
      return;
    }

    try {
      // R2-SET-1: identify the settlement BEFORE signing so this branch uses the
      // same replay guard as the co-sign branch above. The identity is rebuilt
      // from the channel state (never from the wire) and is exactly the draft
      // `proposeSettlement()` will sign.
      let identity: { signKey: string; seqKey: string; digest: string } | undefined;
      try {
        const request = buildSettlementSigningRequest(channel, {
          partyAddresses: (msg.payload as { partyAddresses?: Record<string, string> } | undefined)
            ?.partyAddresses,
        });
        const digest = canonicalSettlementDigest(request.digestHex);
        const seqKey = `${channel.channelId}:${request.sequence}`;
        identity = { signKey: `${seqKey}:${digest}`, seqKey, digest };
      } catch {
        // Cannot even build the draft (e.g. missing settlement addresses). Let
        // `proposeSettlement()` raise the authoritative error; it fails before
        // it signs anything, so there is no leaf to burn.
        identity = undefined;
      }

      if (identity) {
        const cached = await loadSettlementReplay(
          config,
          identity.signKey,
          identity.seqKey,
          identity.digest,
        );
        if (cached) {
          if (cached.kind !== 'proposal') {
            throw new Error(
              'settlement for this channel and sequence was already signed as a co-signature request',
            );
          }
          // Replay the recorded reply. `onSettlementProposed` is not fired again:
          // hosts broadcast/hand off from that callback, and a duplicate must not
          // look like a second settlement.
          await peer.sendMessage({
            type: 'ACK',
            channelId: msg.channelId,
            nonce: msg.nonce,
            payload: cached.response,
          });
          return;
        }
        // R2-CON-6: claim this sequence for this digest before `proposeSettlement`
        // reserves its leaf; a conflicting settlement at the same sequence is
        // refused here rather than signed.
        await reserveSettlementSequence(config, identity.seqKey, identity.digest);
      }

      const { settlementPayload, partialState } = await proposeSettlement(
        channel,
        config.leaseProvider,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        {
          ...(typeof msg.payload === 'object' && msg.payload !== null ? msg.payload : {}),
          // R2-SET-8: never let the peer payload choose the local signer port.
          ...(config.signerPort ? { signerPort: config.signerPort } : {}),
        } as any,
      );
      const response: SettlementProposalResponse = { ok: true, settlementPayload, partialState };
      if (identity) {
        rememberSettlement(
          config,
          identity.signKey,
          identity.seqKey,
          identity.digest,
          'proposal',
          response,
        );
        if (config.settlementReplayStore) {
          await config.settlementReplayStore.set<unknown>(
            `settlement-sign:${identity.signKey}`,
            { kind: 'proposal', response } satisfies SettlementReplayRecord,
          );
          await config.settlementReplayStore.set(`settlement-seq:${identity.seqKey}`, identity.digest);
        }
      }
      await peer.sendMessage({
        type: 'ACK',
        channelId: msg.channelId,
        nonce: msg.nonce,
        payload: response,
      });
      config.onSettlementProposed?.(settlementPayload, peer);
    } catch (err) {
      _sendError(peer, msg.channelId, msg.nonce, `proposeSettlement failed: ${String(err)}`);
    }
  } else {
    config.onSettlementProposed?.(msg.payload, peer);
    _sendAck(peer, msg.channelId, msg.nonce);
  }
}

function _sendAck(peer: OmniaPeer, channelId: string, nonce: number): void {
  peer.sendMessage({
    type: 'ACK',
    channelId,
    nonce,
    payload: { ok: true },
  }).catch(() => { /* best-effort */ });
}

function _sendError(peer: OmniaPeer, channelId: string, nonce: number, reason: string): void {
  peer.sendMessage({
    type: 'ERROR',
    channelId,
    nonce,
    payload: { error: reason },
  }).catch(() => { /* best-effort */ });
}
