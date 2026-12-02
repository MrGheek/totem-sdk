/**
 * RFC-035 B4 (wallet side) — bind the multi-hop forwarder to a wallet peer.
 *
 * The forwarder itself is transport-agnostic: it peels an envelope and locks the
 * outgoing HTLC. What was missing is the hook that recognises a forwarding
 * instruction when it arrives. A wallet receives `STATE_UPDATE` on its relay
 * peer; when the payload carries `forward: { hashlock, envelope }` this node is
 * an intermediary on that route.
 *
 * This module wires the two together and keeps the failure posture of the rest
 * of the coordination stack: an instruction that cannot be matched to a pending
 * received HTLC is reported, never guessed at, and a duplicate is refused rather
 * than locking a second outgoing HTLC for the same hashlock.
 */

import type { ChannelSigner, OmniaChannel, OmniaPeer, OmniaSwarm } from '@totemsdk/omnia';
import type { ChainStateProvider } from '@totemsdk/chain-provider';
import type { WotsLeaseProvider } from '@totemsdk/wots-lease';
import type { RoutingEnvelopeCodec } from '@totemsdk/omnia-router';
import {
  createMultiHopForwarder,
  type HtlcLinkJournal,
  type MultiHopForwarder,
  type RelaySwapQuote,
} from './forwarder.js';

export interface WalletForwardingError {
  reason: 'unknown-channel' | 'not-counterparty' | 'no-pending-htlc' | 'invalid-forward' | 'forward-failed';
  channelId: string;
  hashlock?: string;
  error?: unknown;
}

export interface WalletForwardingOptions {
  /** The wallet's live channels; the forwarder updates them in place. */
  channels: Map<string, OmniaChannel>;
  signer: ChannelSigner;
  leaseProvider: WotsLeaseProvider;
  chainProvider: ChainStateProvider;
  swarm: OmniaSwarm;
  /** Durable journal; a volatile one would strand locked liquidity on restart. */
  linkJournal: HtlcLinkJournal;
  codec?: RoutingEnvelopeCodec;
  /**
   * Recipient-side preimage resolver. Wallets usually resolve from a pending
   * invoice; without it the final hop stays pending (explicit non-terminal).
   */
  resolvePreimage?: (hashlock: string) => Promise<string | undefined> | string | undefined;
  /**
   * R2-RTR-9: verifier for a cross-token swap quote.
   *
   * `createMultiHopForwarder` refuses every cross-asset forward without one, but
   * this wallet-side wrapper never forwarded the option (or the quote carried by
   * the instruction), so a wallet could not forward across assets at all. Supply
   * this to make cross-asset forwarding reachable; same-asset forwarding does
   * not need it.
   */
  verifySwapQuote?: (quote: RelaySwapQuote, payload: string) => Promise<boolean> | boolean;
  /** Clock injection for swap-quote expiry. Defaults to `Date.now()`. */
  now?: () => number;
  /** Observability hook; never used for control flow. */
  onError?: (info: WalletForwardingError) => void;
  onForward?: (info: { hashlock: string; via: string; outChannelId: string; outHtlcId: string }) => void;
  onSettled?: (info: { hashlock: string; inChannelId: string; inHtlcId: string }) => void;
}

export interface WalletForwarding {
  forwarder: MultiHopForwarder;
  /** Register the forwarding instruction handler for one peer. */
  bindPeer(peer: OmniaPeer): () => void;
  /** Detach every bound peer. */
  close(): void;
}

interface ForwardInstruction {
  hashlock: string;
  envelope: string;
  /** R2-RTR-9: the signed deal that authorizes a cross-asset forward. */
  swapQuote?: RelaySwapQuote;
}

function normaliseBigInt(value: unknown): bigint | undefined {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value);
  return undefined;
}

/**
 * R2-RTR-9: decode the swap quote carried by a forwarding instruction.
 *
 * The quote crosses the transport as JSON, so `amountIn`/`amountOut` arrive as
 * strings (or numbers) rather than `bigint`. A quote that does not carry the
 * exact fields the forwarder compares is dropped rather than guessed at: the
 * forwarder then refuses the cross-asset forward for lack of a quote.
 */
function readSwapQuote(value: unknown): RelaySwapQuote | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  const amountIn = normaliseBigInt(raw.amountIn);
  const amountOut = normaliseBigInt(raw.amountOut);
  if (typeof raw.tokenIn !== 'string' || typeof raw.tokenOut !== 'string') return undefined;
  if (amountIn === undefined || amountOut === undefined) return undefined;
  if (typeof raw.expiresAt !== 'number' || !Number.isFinite(raw.expiresAt)) return undefined;
  if (typeof raw.signature !== 'string' || raw.signature.length === 0) return undefined;

  const quote: RelaySwapQuote = {
    tokenIn: raw.tokenIn,
    tokenOut: raw.tokenOut,
    amountIn,
    amountOut,
    expiresAt: raw.expiresAt,
    signature: raw.signature,
  };
  if (typeof raw.maxSlippageBps === 'number') quote.maxSlippageBps = raw.maxSlippageBps;
  if (typeof raw.quotedBy === 'string') quote.quotedBy = raw.quotedBy;
  return quote;
}

function readForwardInstruction(payload: unknown): ForwardInstruction | null {
  if (!payload || typeof payload !== 'object') return null;
  const forward = (payload as { forward?: unknown }).forward;
  if (!forward || typeof forward !== 'object') return null;
  const { hashlock, envelope, swapQuote } = forward as {
    hashlock?: unknown;
    envelope?: unknown;
    swapQuote?: unknown;
  };
  if (typeof hashlock !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hashlock)) return null;
  if (typeof envelope !== 'string' || envelope.length === 0) return null;
  const parsedQuote = readSwapQuote(swapQuote);
  return {
    hashlock,
    envelope,
    ...(parsedQuote ? { swapQuote: parsedQuote } : {}),
  };
}

function normaliseKey(value: string): string {
  const lower = value.trim().toLowerCase();
  return lower.startsWith('0x') ? lower.slice(2) : lower;
}

/**
 * OMN-195: the peer that delivers a forwarding instruction must be the
 * counterparty of the channel the instruction names.
 *
 * `bindPeer` resolves the channel from `message.channelId`, but a relay frame
 * can name any channel id. Without this check any peer that has seen a channel
 * id and a pending hashlock can make the wallet sign an outgoing HTLC.
 */
function isCounterparty(peer: OmniaPeer, channel: OmniaChannel, localDigest: string): boolean {
  const local = normaliseKey(localDigest);
  const parties = channel.parties;
  if (!parties.some((party) => normaliseKey(party.publicKeyDigest) === local)) return false;
  const peerKey = normaliseKey(peer.pubkey);
  if (peerKey.length === 0) return false;
  // Any non-local party is a legitimate counterparty; a third party is not.
  return parties.some((party) => {
    if (normaliseKey(party.publicKeyDigest) === local) return false;
    // R2-RTR-2: `peer.pubkey` is the *transport* identity. On the native swarm
    // that is the ed25519 transport key, not the channel signing digest, so
    // comparing it to `publicKeyDigest` never matched. Bind to the party's
    // declared transport key when it has one, and only fall back to the digest
    // for peers that advertise no separate transport identity.
    const transport = party.transportPubkey ? normaliseKey(party.transportPubkey) : undefined;
    if (transport) return transport === peerKey;
    return normaliseKey(party.publicKeyDigest) === peerKey;
  });
}

export function createWalletForwarding(options: WalletForwardingOptions): WalletForwarding {
  const forwarder = createMultiHopForwarder({
    channels: options.channels,
    signer: options.signer,
    leaseProvider: options.leaseProvider,
    chainProvider: options.chainProvider,
    swarm: options.swarm,
    linkJournal: options.linkJournal,
    ...(options.codec ? { codec: options.codec } : {}),
    ...(options.resolvePreimage ? { resolvePreimage: options.resolvePreimage } : {}),
    ...(options.verifySwapQuote ? { verifySwapQuote: options.verifySwapQuote } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.onForward ? { onForward: options.onForward } : {}),
    ...(options.onSettled ? { onSettled: options.onSettled } : {}),
  });

  const unsubscribers = new Set<() => void>();

  const bindPeer = (peer: OmniaPeer): (() => void) => {
    const unsubscribe = peer.onMessage((message) => {
      // Channel state updates only: coordination kinds carry their own handlers.
      if (message.type !== 'STATE_UPDATE') return;
      const instruction = readForwardInstruction(message.payload);
      if (!instruction) return;

      const channel = options.channels.get(message.channelId);
      if (!channel) {
        options.onError?.({ reason: 'unknown-channel', channelId: message.channelId, hashlock: instruction.hashlock });
        return;
      }

      // OMN-195: only the channel's counterparty may instruct a forward on it.
      // Reject before the pending-HTLC lookup and before any signing.
      if (!isCounterparty(peer, channel, options.signer.publicKeyDigest)) {
        options.onError?.({
          reason: 'not-counterparty',
          channelId: channel.channelId,
          hashlock: instruction.hashlock,
        });
        return;
      }

      // The incoming HTLC is the anchor for the outgoing lock. Without a local,
      // pending, received HTLC the instruction cannot be honoured; guessing
      // (by amount or by recency) would lock liquidity against the wrong leg.
      const htlc = channel.pendingHTLCs.find(
        (candidate) =>
          candidate.status === 'pending'
          && candidate.direction === 'received'
          && candidate.hashlock.toLowerCase() === instruction.hashlock.toLowerCase(),
      );
      if (!htlc) {
        options.onError?.({ reason: 'no-pending-htlc', channelId: channel.channelId, hashlock: instruction.hashlock });
        return;
      }

      void forwarder
        .forwardIncoming({
          inChannelId: channel.channelId,
          inHtlcId: htlc.htlcId,
          hashlock: instruction.hashlock,
          envelope: instruction.envelope,
          // R2-RTR-9: pass the signed deal through, otherwise the forwarder has
          // no quote to verify and every cross-asset forward is refused.
          ...(instruction.swapQuote ? { swapQuote: instruction.swapQuote } : {}),
          // R2-RTR-5: do NOT pass the incoming timeout as the onward deadline —
          // that value can never be strictly earlier, so it made every forward of
          // an unstamped route throw. The forwarder derives the latest deadline
          // that still satisfies the contest-window gap.
        })
        .catch((error: unknown) => {
          options.onError?.({
            reason: 'forward-failed',
            channelId: channel.channelId,
            hashlock: instruction.hashlock,
            error,
          });
        });
    });
    unsubscribers.add(unsubscribe);
    return () => {
      unsubscribers.delete(unsubscribe);
      unsubscribe();
    };
  };

  return {
    forwarder,
    bindPeer,
    close() {
      for (const unsubscribe of unsubscribers) unsubscribe();
      unsubscribers.clear();
    },
  };
}
