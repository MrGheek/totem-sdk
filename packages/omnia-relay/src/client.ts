/**
 * Wallet-side composed Omnia relay client (RFC-034 Phase A).
 *
 * The base relay transport + channel lifecycle lives in `@totemsdk/omnia/relay`
 * (browser-safe, no Hyperswarm). This package sits **above** `@totemsdk/omnia`
 * and composes the higher-level Omnia packages — `@totemsdk/omnia-router` (routing)
 * and, for the single-party halves, `@totemsdk/omnia-factory` / `@totemsdk/omnia-splice`
 * — which themselves depend on `@totemsdk/omnia`. Composing here (never inside
 * `omnia`) keeps the dependency graph acyclic.
 *
 * Phase A serves the methods a single wallet can drive alone:
 *   - `getRoute` / `getSwapRate`  (read-only, `omnia-router`)
 *   - `createFactory`             (single-party; broadcasts the funding TxPoW)
 *   - `spliceIn` / `spliceOut`    (single-party proposer half)
 *
 * The multi-party methods (`openVirtualChannel`, `closeFactory`, `payMultiHop`)
 * stay explicit `UNSUPPORTED` until the coordination protocol (RFC-035).
 */

import {
  createRelayOmniaClient,
  type RelayOmniaClient,
  type RelayOmniaClientOptions,
} from '@totemsdk/omnia/relay';
import { addHTLC, fulfillHTLC, type OmniaChannel, type ChannelSigner, type OmniaSwarm } from '@totemsdk/omnia';
import type { ChainStateProvider } from '@totemsdk/chain-provider';
import type { WotsLeaseProvider } from '@totemsdk/wots-lease';
import {
  createCleartextRoutingCodec,
  hopTimeout,
  planRouteExpiry,
  type ExpiryPolicy,
  type RouterChannel,
} from '@totemsdk/omnia-router';
import {
  createFactory,
  type FactoryParticipant,
  type WotsLeaseBundle,
} from '@totemsdk/omnia-factory';
import {
  quiesceChannel,
  proposeSpliceIn,
  proposeSpliceOut,
  type SpliceLeaseProvider,
} from '@totemsdk/omnia-splice';
import {
  buildGraph,
  queryRoute,
  serializeRoute,
  parseWireRoute,
  serializeSwapAnnouncement,
  getSwapAnnouncements,
  type ChannelGraph,
  type RoutingPort,
} from './routing.js';

export interface OmniaRelayClientOptions extends RelayOmniaClientOptions {
  /** Injected routing topology (defaults to the wallet's own channels). */
  routing?: RoutingPort;
}

function unsupported(message: string): { success: false; error: string; errorCode: string } {
  return { success: false, error: message, errorCode: 'UNSUPPORTED' };
}

function notFound(message: string): { success: false; error: string; errorCode: string } {
  return { success: false, error: message, errorCode: 'NOT_FOUND' };
}

function reqString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Omnia: '${key}' must be a non-empty string`);
  }
  return value;
}

function optString(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function reqBigInt(params: Record<string, unknown>, key: string): bigint {
  const value = params[key];
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value);
  throw new Error(`Omnia: '${key}' must be an integer`);
}

// Normalise a connect name (`totem_omniaPay`) or a client name (`pay`) to the
// client method name used by the base client's truth sets.
function clientName(method: string): string {
  return method.startsWith('totem_omnia')
    ? method.slice('totem_omnia'.length).charAt(0).toLowerCase() + method.slice('totem_omnia'.length + 1)
    : method;
}

function parseParticipants(value: unknown): FactoryParticipant[] {
  if (!Array.isArray(value) || value.length < 2) {
    throw new Error('Omnia createFactory: participants must contain at least two factory participants');
  }
  return value.map((raw) => {
    if (!raw || typeof raw !== 'object') throw new Error('Omnia createFactory: invalid factory participant');
    const p = raw as Record<string, unknown>;
    return {
      partyId: reqString(p, 'partyId'),
      publicKeyDigest: reqString(p, 'publicKeyDigest'),
      addressIndex: typeof p.addressIndex === 'number' ? p.addressIndex : 0,
      contributionAmount: reqBigInt(p, 'contributionAmount'),
      ...(optString(p, 'fundingCoinId') ? { fundingCoinId: optString(p, 'fundingCoinId') } : {}),
      ...(optString(p, 'settlementAddress') ? { settlementAddress: optString(p, 'settlementAddress') } : {}),
    };
  });
}

/**
 * Build the wallet-facing Omnia client: the base relay client plus the Phase A
 * routing and single-party operations, with a truthful `supports()`.
 */
export function createOmniaRelayClient(options: OmniaRelayClientOptions = {}): RelayOmniaClient {
  const base = createRelayOmniaClient(options);
  const routing = options.routing;
  const { signer, leaseProvider, chainProvider } = options;
  const factories = new Map<string, unknown>();

  const hasSignerMaterial = Boolean(signer && leaseProvider);
  const hasFactoryMaterial = Boolean(signer && leaseProvider && chainProvider);

  // RFC-034 §6.1 source ladder: (1) an injected host graph, else (2) the
  // wallet's own channels, else (3) no graph ⇒ explicit UNSUPPORTED (never an
  // empty-graph "no route").
  const hasRoutingGraph = (): boolean => Boolean(routing) || base.channels.size > 0;
  const resolveGraph = (): ChannelGraph | null => {
    if (routing) return buildGraph(routing, base.channels.values());
    const own = [...base.channels.values()];
    if (own.length === 0) return null;
    return buildGraph(undefined, own);
  };

  const jsonSafe = (value: unknown): unknown => {
    if (typeof value === 'bigint') return value.toString();
    if (value instanceof Uint8Array) {
      return `0x${Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
    }
    if (Array.isArray(value)) return value.map(jsonSafe);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, nested]) => [key, jsonSafe(nested)]),
      );
    }
    return value;
  };

  const getChannelState = async (params: Record<string, unknown>): Promise<unknown> => {
    const channelId = reqString(params, 'channelId');
    const channel = base.channels.get(channelId);
    if (!channel) return notFound(`Channel ${channelId} not found`);

    return {
      success: true,
      channel: jsonSafe({
        channelId: channel.channelId,
        status: channel.status,
        tokenId: channel.tokenId,
        tokenScale: channel.tokenScale ?? 0,
        totalValue: channel.totalValue,
        currentSequence: channel.currentSequence,
        parties: channel.parties,
        balances: channel.balances,
        pendingHTLCs: channel.pendingHTLCs,
        latestState: channel.latestState
          ? {
              sequence: channel.latestState.sequence,
              balances: channel.latestState.balances,
              pendingHTLCs: channel.latestState.pendingHTLCs,
            }
          : null,
        createdAt: channel.createdAt,
        updatedAt: channel.updatedAt,
      }),
    };
  };

  const getRoute = async (params: Record<string, unknown>): Promise<unknown> => {
    const graph = resolveGraph();
    if (!graph) return unsupported('Omnia getRoute: no routing graph configured.');
    const route = queryRoute(graph, {
      from: reqString(params, 'fromPartyId'),
      to: reqString(params, 'toPartyId'),
      amount: reqBigInt(params, 'amount'),
      tokenId: reqString(params, 'tokenId'),
      ...(optString(params, 'targetTokenId') ? { targetTokenId: optString(params, 'targetTokenId')! } : {}),
      ...(typeof params.maxHops === 'number' ? { maxHops: params.maxHops } : {}),
    });
    if (!route) return { success: false, error: 'No route found', errorCode: 'ROUTE_NOT_FOUND' };
    return { success: true, route: serializeRoute(route) };
  };

  const getSwapRate = async (params: Record<string, unknown>): Promise<unknown> => {
    const graph = resolveGraph();
    if (!graph) return unsupported('Omnia getSwapRate: no routing graph configured.');
    const announcements = getSwapAnnouncements(graph, reqString(params, 'tokenIn'), reqString(params, 'tokenOut'));
    return { success: true, announcements: announcements.map(serializeSwapAnnouncement) };
  };

  const createFactoryOp = async (params: Record<string, unknown>): Promise<unknown> => {
    if (!hasFactoryMaterial) {
      return unsupported('Omnia createFactory requires wallet signing material (signer, lease, chain provider).');
    }
    const participants = parseParticipants(params.participants);
    const tokenId = optString(params, 'tokenId') ?? '0x00';
    const tokenScale = typeof params.tokenScale === 'number' ? params.tokenScale : 0;
    const bundle: WotsLeaseBundle = {
      leaseProvider: leaseProvider as WotsLeaseProvider as unknown as WotsLeaseBundle['leaseProvider'],
      signer: signer!,
    };
    const factory = await createFactory(participants, tokenId, bundle, chainProvider as ChainStateProvider, tokenScale);
    factories.set(factory.factoryId, factory);
    return {
      success: true,
      factoryId: factory.factoryId,
      status: factory.status,
      ...(factory.fundingTxId ? { fundingTxId: factory.fundingTxId } : {}),
    };
  };

  const splice = (dir: 'in' | 'out') => async (params: Record<string, unknown>): Promise<unknown> => {
    if (!hasSignerMaterial) {
      return unsupported(`Omnia splice${dir === 'in' ? 'In' : 'Out'} requires wallet signing material.`);
    }
    const channelId = reqString(params, 'channelId');
    const channel = base.channels.get(channelId) as OmniaChannel | undefined;
    if (!channel) return notFound(`Channel ${channelId} not found`);
    const spliceLease: SpliceLeaseProvider = { signer: signer!, wotsLease: leaseProvider as WotsLeaseProvider };
    const quiesced = await quiesceChannel(channel, spliceLease);
    const proposal = dir === 'in'
      ? await proposeSpliceIn(quiesced, reqString(params, 'additionalCoinId'), reqBigInt(params, 'additionalAmount'), spliceLease)
      : await proposeSpliceOut(quiesced, reqBigInt(params, 'withdrawAmount'), reqString(params, 'withdrawAddress'), spliceLease);
    // The on-chain half (accept + finalize) is Phase B (RFC-035).
    return {
      success: true,
      channelId,
      spliceId: proposal.spliceId,
      spliceTxHex: proposal.spliceTxHex,
      proposerSignature: proposal.proposerSignature,
    };
  };

  /**
   * Multi-hop payment (RFC-035 B4, wallet side). Routes over the injected graph
   * and locks an HTLC on the **first-hop** channel this wallet is a party to,
   * then forwards the STATE_UPDATE to that counterparty. The intermediary hops
   * and the recipient's preimage reveal are peer-coordinated (the sender already
   * holds/already generated the hashlock). `fulfillMultiHop` closes the receiving
   * side.
   */
  const payMultiHop = async (params: Record<string, unknown>): Promise<unknown> => {
    if (!hasSignerMaterial || !signer || !leaseProvider) {
      return unsupported('Omnia payMultiHop requires wallet signing material.');
    }
    const graph = resolveGraph();
    if (!graph) return unsupported('Omnia payMultiHop: no routing graph configured.');

    const from = options.localParticipant?.publicKeyDigest ?? signer.publicKeyDigest;
    const route = params.route
      ? parseWireRoute(params.route)
      : queryRoute(graph, {
          from,
          to: reqString(params, 'toPartyId'),
          amount: reqBigInt(params, 'amount'),
          tokenId: reqString(params, 'tokenId'),
          targetTokenId: optString(params, 'targetTokenId'),
          ...(typeof params.maxHops === 'number' ? { maxHops: params.maxHops } : {}),
        });
    if (!route) return { success: false, error: 'No route found', errorCode: 'ROUTE_NOT_FOUND' };

    // OMN-154: a caller-supplied route must pay the requested amount, token and
    // recipient; otherwise an approved intent can execute an unrelated route.
    if (params.route) {
      const requestedAmount = reqBigInt(params, 'amount');
      const requestedToken = reqString(params, 'tokenId');
      const requestedTo = reqString(params, 'toPartyId');
      const first = route.hops[0] as { from?: string; amount?: bigint; tokenId?: string };
      const last = route.hops[route.hops.length - 1] as { to?: string };
      if (
        (first.from !== undefined && first.from !== from)
        || first.amount !== requestedAmount
        || (first.tokenId !== undefined && first.tokenId !== requestedToken)
        || (last.to !== undefined && last.to !== requestedTo)
      ) {
        return {
          success: false,
          error: 'Route does not match the payment request',
          errorCode: 'ROUTE_MISMATCH',
        };
      }
    }

    const firstHop = route.hops[0] as { channelId: string; to: string; amount: bigint; isSwap?: boolean };
    if (route.hops.some((hop) => (hop as { isSwap?: boolean }).isSwap)) {
      return unsupported('Omnia payMultiHop does not support cross-token swap hops.');
    }
    const channel = base.channels.get(firstHop.channelId) as OmniaChannel | undefined;
    if (!channel) return notFound(`Channel ${firstHop.channelId} not found`);

    // Read every parameter an execution needs before signing anything.
    const hashlock = reqString(params, 'hashlock');
    const preimage = optString(params, 'preimage');
    const timeoutBlock = reqBigInt(params, 'expiryBlock');

    // OMN-193/194: plan and validate the WHOLE onward expiry schedule before
    // addHTLC signs and stores the first hop. A route that cannot fund every
    // hop, or whose supplied deadlines are not strictly decreasing by at least
    // the contest window, must lock nothing.
    //
    // The payer only holds its own channels. Unknown hops assume the documented
    // eltoo contest delay, and a caller-supplied `hopTimeoutDeltaBlocks` can
    // only raise the derived floor — never lower it to a one-block spread.
    const planChannels = new Map<string, RouterChannel>();
    for (const hop of route.hops) {
      const known = base.channels.get(hop.channelId) as unknown as RouterChannel | undefined;
      if (known) planChannels.set(hop.channelId, known);
    }
    const requestedDelta = typeof params.hopTimeoutDeltaBlocks === 'number'
      && Number.isFinite(params.hopTimeoutDeltaBlocks)
      ? BigInt(Math.max(0, Math.trunc(params.hopTimeoutDeltaBlocks)))
      : undefined;
    const expiryPolicy: ExpiryPolicy = {
      recoveryMarginBlocks: 1,
      defaultContestDelayBlocks: 256,
      allowUnknownChannels: true,
      ...(requestedDelta !== undefined ? { minHopExpiryDelta: requestedDelta } : {}),
    };
    const expiryPlan = planRouteExpiry(planChannels, route, timeoutBlock, route.hops.length, expiryPolicy);
    if (!expiryPlan.ok) {
      return {
        success: false,
        error: `EXPIRY_PLAN_FAILED: ${expiryPlan.error}`,
        errorCode: 'EXPIRY_PLAN_FAILED',
      };
    }
    const delta = expiryPlan.plan.delta;

    const timeouts: bigint[] = [timeoutBlock];
    for (let index = 1; index < route.hops.length; index++) {
      const declared = (route.hops[index] as { timeoutBlock?: bigint }).timeoutBlock;
      const previous = timeouts[index - 1]!;
      // Step one lock back from the previous effective deadline (which is
      // `expiryBlock - index*delta` until an explicit route timeout changes the
      // chain), so an earlier explicit deadline still yields a full delta.
      const derived = hopTimeout(previous, delta, 1);
      const chosen = declared ?? derived;
      if (chosen <= 0n || chosen >= previous) {
        return {
          success: false,
          error: `Omnia payMultiHop: hop ${index} timeout ${chosen.toString()} is not strictly before `
            + `hop ${index - 1} (${previous.toString()})`,
          errorCode: 'ROUTE_EXPIRY_REJECTED',
        };
      }
      if (previous - chosen < delta) {
        return {
          success: false,
          error: `Omnia payMultiHop: hop ${index} leaves ${(previous - chosen).toString()} blocks of slack, `
            + `below the ${delta.toString()}-block contest floor`,
          errorCode: 'ROUTE_EXPIRY_REJECTED',
        };
      }
      timeouts.push(chosen);
    }

    const result = await addHTLC(
      channel,
      {
        amount: firstHop.amount,
        hashlock,
        timeoutBlock,
        direction: 'offered',
        counterpartPublicKeyDigest: firstHop.to,
      },
      leaseProvider,
      signer,
    );
    base.channels.set(result.channel.channelId, result.channel);

    // Build the onward envelope from the validated schedule. Every hop is
    // bounded strictly before the HTLC that funds it so a route that dies
    // downstream can unwind in order (RFC-035 §9).
    const onward = route.hops.slice(1).map((hop, index) => ({ ...hop, timeoutBlock: timeouts[index + 1]! }));

    // A failure after the lock cannot throw away the handle: the HTLC is live
    // and the caller needs its id (and the refund obligation) to recover.
    try {
      const forward = onward.length > 0
        ? { hashlock, envelope: createCleartextRoutingCodec().build(onward as never) }
        : undefined;
      const peer = await base.swarm.connectToPeer(firstHop.to, firstHop.channelId);
      await peer.sendMessage({
        type: 'STATE_UPDATE',
        channelId: result.channel.channelId,
        nonce: Date.now(),
        payload: {
          ...result.partialState,
          ...(forward ? { forward } : {}),
        },
      });
    } catch (err) {
      return {
        success: false,
        state: 'first-hop-accepted' as const,
        status: 'first-hop-accepted' as const,
        settled: false,
        terminal: false,
        error: `Omnia payMultiHop: first hop is locked but the onward forward failed: `
          + `${err instanceof Error ? err.message : String(err)}`,
        errorCode: 'FORWARD_FAILED',
        ...(preimage ? { preimage } : {}),
        route: serializeRoute(route),
        firstHopChannelId: result.channel.channelId,
        htlcId: result.htlcId,
        pendingRefunds: [{
          channelId: result.channel.channelId,
          htlcId: result.htlcId,
          reason: 'first-hop HTLC is locked; the onward forward was not delivered',
          timeoutBlock: timeoutBlock.toString(),
        }],
      };
    }

    return {
      success: false,
      state: 'first-hop-accepted' as const,
      status: 'first-hop-accepted' as const,
      settled: false,
      terminal: false,
      ...(preimage ? { preimage } : {}),
      route: serializeRoute(route),
      firstHopChannelId: result.channel.channelId,
      htlcId: result.htlcId,
    };
  };

  const supports = (method: string): boolean | { supported: boolean; reason?: string } => {
    const name = clientName(method);
    if (name === 'getRoute' || name === 'getSwapRate' || name === 'getChannelState') {
      return hasRoutingGraph()
        ? true
        : { supported: false, reason: `Omnia ${name}: no routing graph configured.` };
    }
    if (name === 'createFactory') {
      return hasFactoryMaterial
        ? true
        : { supported: false, reason: 'Omnia createFactory requires wallet signing material (signer, lease, chain provider).' };
    }
    if (name === 'spliceIn' || name === 'spliceOut') {
      return hasSignerMaterial
        ? true
        : { supported: false, reason: `Omnia ${name} requires wallet signing material.` };
    }
    if (name === 'payMultiHop') {
      return hasSignerMaterial && hasRoutingGraph()
        ? true
        : { supported: false, reason: 'Omnia payMultiHop requires wallet signing material and a routing graph.' };
    }
    // Everything else defers to the base client (open/pay/settle/close are wired;
    // openVirtualChannel/closeFactory remain Phase B refusals).
    return base.supports(method);
  };

  return {
    ...base,
    getRoute,
    getChannelState,
    getSwapRate,
    createFactory: createFactoryOp,
    spliceIn: splice('in'),
    spliceOut: splice('out'),
    payMultiHop,
    supports,
  };
}

/**
 * Reveal the preimage for an incoming multi-hop HTLC (RFC-035 B4, receiving side):
 * fulfil the HTLC on `channel` and forward the updated STATE_UPDATE to the peer,
 * so the preimage propagates back along the route.
 */
export async function fulfillMultiHop(params: {
  channel: OmniaChannel;
  htlcId: string;
  preimage: string;
  leaseProvider: WotsLeaseProvider;
  signer: ChannelSigner;
  chainProvider: ChainStateProvider;
  swarm: OmniaSwarm;
}): Promise<{ success: boolean; channel: OmniaChannel; htlcId: string }> {
  const { channel, htlcId, preimage, leaseProvider, signer, chainProvider, swarm } = params;
  const result = await fulfillHTLC(channel, htlcId, preimage, leaseProvider, chainProvider, signer);
  const remote = channel.parties.find((p) => p.publicKeyDigest !== signer.publicKeyDigest);
  if (remote) {
    const peer = await swarm.connectToPeer(remote.publicKeyDigest, channel.channelId);
    await peer.sendMessage({
      type: 'STATE_UPDATE',
      channelId: channel.channelId,
      nonce: Date.now(),
      payload: { ...result.partialState, preimage },
    });
  }
  return { success: true, channel: result.channel, htlcId };
}
