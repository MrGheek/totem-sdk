/**
 * @totemsdk/omnia-relay — composed wallet client (RFC-034 Phase A).
 */

import { createOmniaRelayClient } from '../client.js';
import { createChannelRoutingPort } from '../routing.js';
import type { RoutingPort } from '../routing.js';
import { DefaultEltooPaymentProgram } from '@totemsdk/omnia';
import type { OmniaSwarm, OmniaPeer, OmniaChannel } from '@totemsdk/omnia';
import type { ChannelGraphEdge, SwapAnnouncement } from '@totemsdk/omnia-router';

function fakeSwarm(): OmniaSwarm {
  return {
    advertise: jest.fn(),
    connectToPeer: jest.fn(async () => ({}) as OmniaPeer),
    listenForChannels: jest.fn(() => () => {}),
    broadcast: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
  } as unknown as OmniaSwarm;
}

const edge = (
  channelId: string,
  from: string,
  to: string,
  availableBalance: bigint,
): ChannelGraphEdge => ({
  channelId,
  from,
  to,
  tokenId: '0x00',
  availableBalance,
  htlcCapacity: availableBalance,
  feeRate: 0n,
});

function topology(): RoutingPort {
  return {
    snapshot: () => [
      edge('ch-ab', 'alice', 'bob', 1_000_000n),
      edge('ch-bc', 'bob', 'carol', 1_000_000n),
    ],
  };
}

describe('createOmniaRelayClient — base inheritance', () => {
  it('serves the base channel registry', async () => {
    const client = createOmniaRelayClient({ swarm: fakeSwarm() });
    const result = (await client.getChannels()) as { success: boolean; channels: unknown[] };
    expect(result.success).toBe(true);
    expect(result.channels).toEqual([]);
    await client.close();
  });
});

describe('createOmniaRelayClient — getRoute / getSwapRate (RFC-034 A0)', () => {
  it('finds a multi-hop route from the injected topology', async () => {
    const client = createOmniaRelayClient({ swarm: fakeSwarm(), routing: topology() });
    const result = (await client.getRoute({
      fromPartyId: 'alice',
      toPartyId: 'carol',
      amount: 100n,
      tokenId: '0x00',
    })) as { success: boolean; route: { hops: unknown[]; totalFees: string } };
    expect(result.success).toBe(true);
    expect(result.route.hops).toHaveLength(2);
    // bigints are serialized to decimal strings on the wire.
    expect(typeof result.route.totalFees).toBe('string');
    await client.close();
  });

  it('returns ROUTE_NOT_FOUND when no path exists', async () => {
    const client = createOmniaRelayClient({ swarm: fakeSwarm(), routing: topology() });
    const result = (await client.getRoute({
      fromPartyId: 'alice',
      toPartyId: 'dave',
      amount: 100n,
      tokenId: '0x00',
    })) as { success: boolean; errorCode: string };
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('ROUTE_NOT_FOUND');
    await client.close();
  });

  it('returns announced cross-token swaps from the injected topology', async () => {
    const swap: SwapAnnouncement = {
      intermediaryPubKey: 'bob',
      tokenIn: '0x00',
      tokenOut: '0xFEED',
      rate: '0.95',
      inboundChannelId: 'ch-ab',
      outboundChannelId: 'ch-bc',
      maxAmountIn: 1_000n,
    };
    const routing: RoutingPort = { snapshot: topology().snapshot, swaps: () => [swap] };
    const client = createOmniaRelayClient({ swarm: fakeSwarm(), routing });
    const result = (await client.getSwapRate({ tokenIn: '0x00', tokenOut: '0xFEED' })) as {
      success: boolean;
      announcements: Array<{ rate: string; maxAmountIn: string }>;
    };
    expect(result.success).toBe(true);
    expect(result.announcements).toHaveLength(1);
    expect(result.announcements[0].rate).toBe('0.95');
    expect(result.announcements[0].maxAmountIn).toBe('1000');
    await client.close();
  });
});

describe('createOmniaRelayClient — routing source ladder (RFC-034 §6.1)', () => {
  const channel = (): OmniaChannel =>
    ({
      channelId: 'ch-own',
      status: 'active',
      fundingCoinId: '0xFUND',
      tokenId: '0x00',
      totalValue: 1_000_000n,
      currentSequence: 1,
      parties: [
        { partyId: 'alice', publicKeyDigest: 'alice', addressIndex: 0 },
        { partyId: 'bob', publicKeyDigest: 'bob', addressIndex: 1 },
      ],
      pendingHTLCs: [],
      balances: { alice: 1_000_000n, bob: 0n },
    }) as unknown as OmniaChannel;

  it('OMN-120: only active channels become routing edges', () => {
    const port = createChannelRoutingPort(() => [
      channel(),
      { ...channel(), channelId: 'ch-opening', status: 'opening' },
      { ...channel(), channelId: 'ch-closing', status: 'closing_mutual' },
    ]);
    expect([...port.snapshot()].map((e) => e.channelId)).toEqual(['ch-own', 'ch-own']);
  });

  it('returns explicit UNSUPPORTED when no graph source and no own channels', async () => {
    const client = createOmniaRelayClient({ swarm: fakeSwarm() });
    const route = (await client.getRoute({
      fromPartyId: 'alice',
      toPartyId: 'bob',
      amount: 1n,
      tokenId: '0x00',
    })) as { success: boolean; errorCode: string; error: string };
    expect(route.success).toBe(false);
    expect(route.errorCode).toBe('UNSUPPORTED');
    expect(route.error).toMatch(/no routing graph configured/);

    const swap = (await client.getSwapRate({ tokenIn: '0x00', tokenOut: '0xFEED' })) as {
      errorCode: string;
    };
    expect(swap.errorCode).toBe('UNSUPPORTED');

    // supports() mirrors the refusal (RFC-014 Amendment A truthfulness).
    const verdict = client.supports('getRoute');
    expect(typeof verdict === 'boolean' ? verdict : verdict.supported).toBe(false);
    await client.close();
  });

  it('falls back to the wallet\'s own channels (source #2)', async () => {
    const client = createOmniaRelayClient({
      swarm: fakeSwarm(),
      channels: new Map([['ch-own', channel()]]),
    });
    const result = (await client.getRoute({
      fromPartyId: 'alice',
      toPartyId: 'bob',
      amount: 100n,
      tokenId: '0x00',
    })) as { success: boolean; route: { hops: unknown[] } };
    expect(result.success).toBe(true);
    expect(result.route.hops).toHaveLength(1);
    expect(client.supports('getRoute')).toBe(true);
    await client.close();
  });

  it('createChannelRoutingPort adapts a live channel source', async () => {
    const port = createChannelRoutingPort(() => [channel()]);
    const edges = [...port.snapshot()];
    expect(edges).toHaveLength(2);
    expect(edges[0]).toMatchObject({ channelId: 'ch-own', from: 'alice', to: 'bob' });
  });
});

describe('createOmniaRelayClient — single-party refusals without signing material', () => {
  it('returns reasoned UNSUPPORTED for createFactory without material', async () => {
    const client = createOmniaRelayClient({ swarm: fakeSwarm() });
    const result = (await client.createFactory({})) as { errorCode: string; error: string };
    expect(result.errorCode).toBe('UNSUPPORTED');
    expect(result.error).toMatch(/signing material/);
    await client.close();
  });

  it('returns reasoned UNSUPPORTED for spliceIn without material', async () => {
    const client = createOmniaRelayClient({ swarm: fakeSwarm() });
    const result = (await client.spliceIn({ channelId: 'c1' })) as { errorCode: string };
    expect(result.errorCode).toBe('UNSUPPORTED');
    await client.close();
  });
});

describe('createOmniaRelayClient — supports() truth table (RFC-014 Amendment A)', () => {
  const verdict = (v: boolean | { supported: boolean }) => (typeof v === 'boolean' ? v : v.supported);

  it('reports routing supported and Phase B unsupported', async () => {
    const client = createOmniaRelayClient({ swarm: fakeSwarm(), routing: topology() });
    expect(client.supports('getRoute')).toBe(true);
    expect(client.supports('totem_omniaGetSwapRate')).toBe(true);
    // Phase B methods stay unsupported.
    expect(verdict(client.supports('openVirtualChannel'))).toBe(false);
    expect(verdict(client.supports('closeFactory'))).toBe(false);
    expect(verdict(client.supports('payMultiHop'))).toBe(false);
    await client.close();
  });

  it('reports single-party mutators unsupported without material, supported with it', async () => {
    const bare = createOmniaRelayClient({ swarm: fakeSwarm() });
    expect(verdict(bare.supports('createFactory'))).toBe(false);
    expect(verdict(bare.supports('spliceIn'))).toBe(false);
    await bare.close();

    const wired = createOmniaRelayClient({
      swarm: fakeSwarm(),
      signer: { publicKeyDigest: 'aa', sign: async () => new Uint8Array() } as never,
      leaseProvider: { reserveKeyUse: async () => ({}), commitKeyUse: async () => {}, burnReservation: async () => {} } as never,
      chainProvider: {} as never,
    });
    expect(verdict(wired.supports('createFactory'))).toBe(true);
    expect(verdict(wired.supports('totem_omniaSpliceOut'))).toBe(true);
    await wired.close();
  });
});

describe('createOmniaRelayClient — payMultiHop (RFC-035 B4)', () => {
  const ALICE = '0x' + 'aa'.repeat(32);
  const BOB = '0x' + 'bb'.repeat(32);

  const activeChannel = (): OmniaChannel =>
    ({
      channelId: 'ch-1',
      fundingTxId: '0x' + 'ef'.repeat(32),
      fundingCoinId: '0x' + 'cc'.repeat(32),
      fundingScript: 'RETURN TRUE',
      programId: DefaultEltooPaymentProgram.id,
      programVersion: DefaultEltooPaymentProgram.version,
      fundingAddress: '0x' + 'dd'.repeat(32),
      tokenId: '0x00',
      tokenScale: 0,
      totalValue: 1000n,
      parties: [
        { partyId: 'alice', publicKeyDigest: ALICE, addressIndex: 0 },
        { partyId: 'bob', publicKeyDigest: BOB, addressIndex: 1 },
      ],
      balances: { alice: 600n, bob: 400n },
      pendingHTLCs: [],
      currentSequence: 1,
      latestState: null,
      stateLog: [],
      status: 'active',
      channelType: 'direct',
      createdAt: 1,
      updatedAt: 1,
    }) as unknown as OmniaChannel;

  function swarmWithPeer(sendMessage: jest.Mock): OmniaSwarm {
    return {
      advertise: jest.fn(),
      connectToPeer: jest.fn(async () => ({ sendMessage }) as unknown as OmniaPeer),
      listenForChannels: jest.fn(() => () => {}),
      broadcast: jest.fn(async () => {}),
      close: jest.fn(async () => {}),
    } as unknown as OmniaSwarm;
  }

  const signer = { publicKeyDigest: ALICE, sign: jest.fn(async () => new Uint8Array(64).fill(1)) } as never;
  let leaf = 0;
const leaseProvider = {
    reserveKeyUse: jest.fn(async () => { leaf += 1; return { reservationId: `r-${leaf}`, indices: { addressIndex: 0, l1: 0, l2: leaf }, expiresAt: Date.now() + 1000 }; }),
    commitKeyUse: jest.fn(async () => {}),
    burnReservation: jest.fn(async () => {}),
  } as never;

  it('locks an HTLC on the first hop and forwards the STATE_UPDATE', async () => {
    const sendMessage = jest.fn(async (_m: unknown) => {});
    const swarm = swarmWithPeer(sendMessage);
    const channel = activeChannel();
    const client = createOmniaRelayClient({
      swarm,
      channels: new Map([[channel.channelId, channel]]),
      signer,
      leaseProvider,
      chainProvider: {} as never,
      localParticipant: { partyId: 'alice', publicKeyDigest: ALICE, addressIndex: 0 },
    });

    expect(client.supports('payMultiHop')).toBe(true);
    const result = (await client.payMultiHop({
      toPartyId: BOB,
      amount: 100n,
      tokenId: '0x00',
      hashlock: '0x' + '11'.repeat(32),
      expiryBlock: 100n,
    })) as { status: string; settled: boolean; htlcId: string; firstHopChannelId: string };
    expect(result.status).toBe('first-hop-accepted');
    expect(result.settled).toBe(false);
    expect(result.htlcId).toBeTruthy();
    expect(result.firstHopChannelId).toBe(channel.channelId);

    const updated = client.channels.get(channel.channelId);
    expect(updated?.pendingHTLCs.length).toBe(1);
    expect(swarm.connectToPeer).toHaveBeenCalledWith(BOB, channel.channelId);
    expect(sendMessage).toHaveBeenCalled();
    const sent = sendMessage.mock.calls[0][0] as { type: string };
    expect(sent.type).toBe('STATE_UPDATE');
    await client.close();
  });

  it('refuses a route that does not match the requested amount (OMN-154)', async () => {
    const sendMessage = jest.fn(async (_m: unknown) => {});
    const swarm = swarmWithPeer(sendMessage);
    const channel = { ...activeChannel(), channelId: 'ch-mismatch' } as OmniaChannel;
    const client = createOmniaRelayClient({
      swarm,
      channels: new Map([[channel.channelId, channel]]),
      signer,
      leaseProvider,
      chainProvider: {} as never,
      localParticipant: { partyId: 'alice', publicKeyDigest: ALICE, addressIndex: 0 },
    });

    const result = (await client.payMultiHop({
      toPartyId: BOB,
      amount: '100',
      tokenId: '0x00',
      hashlock: '0x' + '11'.repeat(32),
      expiryBlock: '100',
      route: {
        tokenIn: '0x00',
        tokenOut: '0x00',
        totalFees: '0',
        estimatedBlocks: 10,
        hops: [
          { channelId: channel.channelId, from: ALICE, to: BOB, amount: '999', tokenId: '0x00' },
        ],
      },
    })) as { success: boolean; errorCode: string };

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('ROUTE_MISMATCH');
    expect(sendMessage).not.toHaveBeenCalled();
    await client.close();
  });

  it('accepts a canonical wire route and uses its first hop', async () => {
    const sendMessage = jest.fn(async (_m: unknown) => {});
    const swarm = swarmWithPeer(sendMessage);
    const channel = { ...activeChannel(), channelId: 'ch-route' } as OmniaChannel;
    const client = createOmniaRelayClient({
      swarm,
      channels: new Map([[channel.channelId, channel]]),
      signer,
      leaseProvider,
      chainProvider: {} as never,
      localParticipant: { partyId: 'alice', publicKeyDigest: ALICE, addressIndex: 0 },
    });

    const result = (await client.payMultiHop({
      toPartyId: BOB,
      amount: '100',
      tokenId: '0x00',
      hashlock: '0x' + '11'.repeat(32),
      preimage: '0x' + '22'.repeat(32),
      expiryBlock: '100',
      route: {
        tokenIn: '0x00',
        tokenOut: '0x00',
        totalFees: '0',
        estimatedBlocks: 10,
        hops: [
          { channelId: channel.channelId, from: ALICE, to: BOB, amount: '100', tokenId: '0x00' },
        ],
      },
    })) as { status: string; settled: boolean; firstHopChannelId: string; preimage?: string };

    expect(result.status).toBe('first-hop-accepted');
    expect(result.settled).toBe(false);
    expect(result.firstHopChannelId).toBe(channel.channelId);
    expect(result.preimage).toBe('0x' + '22'.repeat(32));
    await client.close();
  });

  it('rejects cross-token swap hops before locking', async () => {
    const swarm = swarmWithPeer(jest.fn());
    const channel = { ...activeChannel(), channelId: 'ch-swap' } as OmniaChannel;
    const client = createOmniaRelayClient({
      swarm,
      channels: new Map([[channel.channelId, channel]]),
      signer,
      leaseProvider,
      chainProvider: {} as never,
      localParticipant: { partyId: 'alice', publicKeyDigest: ALICE, addressIndex: 0 },
    });

    const result = (await client.payMultiHop({
      toPartyId: BOB,
      amount: '100',
      tokenId: '0x00',
      hashlock: '0x' + '11'.repeat(32),
      preimage: '0x' + '22'.repeat(32),
      expiryBlock: '100',
      route: {
        tokenIn: '0x00',
        tokenOut: '0x01',
        totalFees: '0',
        estimatedBlocks: 10,
        hops: [{
          channelId: channel.channelId, from: ALICE, to: BOB, amount: '100', tokenId: '0x00',
          isSwap: true, tokenIn: '0x00', tokenOut: '0x01',
          amountIn: '100', amountOut: '90', rate: '0.9',
          inboundChannelId: channel.channelId, outboundChannelId: channel.channelId,
        }],
      },
    })) as { errorCode: string };

    expect(result.errorCode).toBe('UNSUPPORTED');
    expect(swarm.connectToPeer).not.toHaveBeenCalled();
    await client.close();
  });

  it('reports reasoned UNSUPPORTED without signing material', async () => {
    const client = createOmniaRelayClient({ swarm: swarmWithPeer(jest.fn()), channels: new Map([[activeChannel().channelId, activeChannel()]]) });
    const verdict = client.supports('payMultiHop');
    expect(typeof verdict === 'boolean' ? verdict : verdict.supported).toBe(false);
    const result = (await client.payMultiHop({ toPartyId: BOB, amount: 1n, tokenId: '0x00' })) as { errorCode: string };
    expect(result.errorCode).toBe('UNSUPPORTED');
    await client.close();
  });

  // ── OMN-193 / OMN-194 ────────────────────────────────────────────────────
  const CAROL = '0x' + 'cc'.repeat(32);
  const DAVE = '0x' + 'dd'.repeat(32);

  function threeHopRoute(firstChannelId: string, overrides: Array<Record<string, unknown>> = []) {
    return {
      tokenIn: '0x00',
      tokenOut: '0x00',
      totalFees: '0',
      estimatedBlocks: 6,
      hops: [
        { channelId: firstChannelId, from: ALICE, to: BOB, amount: '100', tokenId: '0x00', ...overrides[0] },
        { channelId: 'ch-bc', from: BOB, to: CAROL, amount: '100', tokenId: '0x00', ...overrides[1] },
        { channelId: 'ch-cd', from: CAROL, to: DAVE, amount: '100', tokenId: '0x00', ...overrides[2] },
      ],
    };
  }

  function multiHopSetup(channelId: string) {
    const sendMessage = jest.fn(async (_m: unknown) => {});
    const swarm = swarmWithPeer(sendMessage);
    const channel = { ...activeChannel(), channelId, contestDelayBlocks: 256 } as OmniaChannel;
    const client = createOmniaRelayClient({
      swarm,
      channels: new Map([[channel.channelId, channel]]),
      signer,
      leaseProvider,
      chainProvider: {} as never,
      localParticipant: { partyId: 'alice', publicKeyDigest: ALICE, addressIndex: 0 },
    });
    return { client, swarm, sendMessage, channel };
  }

  function forwardTimeouts(sendMessage: jest.Mock): bigint[] {
    const sent = sendMessage.mock.calls[0][0] as { payload: { forward?: { envelope: string } } };
    const envelope = sent.payload.forward?.envelope;
    expect(envelope).toBeDefined();
    return (JSON.parse(envelope!) as Array<{ timeoutBlock: string }>)
      .map((hop) => BigInt(hop.timeoutBlock));
  }

  it('OMN-193: validates the whole expiry plan before locking the first hop', async () => {
    const { client, swarm, sendMessage, channel } = multiHopSetup('ch-om193-expiry');

    const result = (await client.payMultiHop({
      toPartyId: DAVE,
      amount: '100',
      tokenId: '0x00',
      hashlock: '0x' + '11'.repeat(32),
      expiryBlock: '300',
      route: threeHopRoute(channel.channelId),
    })) as { success: boolean; errorCode: string; error: string };

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('EXPIRY_PLAN_FAILED');
    expect(result.error).toMatch(/cannot fit 3 locks/);
    // Nothing was signed, locked or sent.
    expect(client.channels.get(channel.channelId)?.pendingHTLCs).toHaveLength(0);
    expect(swarm.connectToPeer).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    await client.close();
  });

  it('OMN-194: onward gaps meet the 256-block contest floor', async () => {
    const { client, sendMessage, channel } = multiHopSetup('ch-om194-floor');

    const result = (await client.payMultiHop({
      toPartyId: DAVE,
      amount: '100',
      tokenId: '0x00',
      hashlock: '0x' + '11'.repeat(32),
      expiryBlock: '10000',
      route: threeHopRoute(channel.channelId),
    })) as { status: string };

    expect(result.status).toBe('first-hop-accepted');
    // R2-RTR-1: the gap covers both channels' contest windows.
    expect(forwardTimeouts(sendMessage)).toEqual([9487n, 8974n]);
    expect(10000n - 9487n).toBeGreaterThanOrEqual(512n);
    expect(9487n - 8974n).toBeGreaterThanOrEqual(512n);
    await client.close();
  });

  it('OMN-194: a too-small caller delta is ignored, never a one-block spread', async () => {
    const { client, sendMessage, channel } = multiHopSetup('ch-om194-delta');

    const result = (await client.payMultiHop({
      toPartyId: DAVE,
      amount: '100',
      tokenId: '0x00',
      hashlock: '0x' + '11'.repeat(32),
      expiryBlock: '10000',
      hopTimeoutDeltaBlocks: 1,
      route: threeHopRoute(channel.channelId),
    })) as { status: string };

    expect(result.status).toBe('first-hop-accepted');
    expect(forwardTimeouts(sendMessage)).toEqual([9487n, 8974n]);
    await client.close();
  });

  it('OMN-194: a non-decreasing route timeout is rejected before locking', async () => {
    const { client, sendMessage, channel } = multiHopSetup('ch-om194-nondecreasing');

    const result = (await client.payMultiHop({
      toPartyId: DAVE,
      amount: '100',
      tokenId: '0x00',
      hashlock: '0x' + '11'.repeat(32),
      expiryBlock: '10000',
      route: threeHopRoute(channel.channelId, [
        {},
        { timeoutBlock: '9000' },
        { timeoutBlock: '9000' },
      ]),
    })) as { success: boolean; errorCode: string; error: string };

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('ROUTE_EXPIRY_REJECTED');
    expect(result.error).toMatch(/not strictly before/);
    expect(client.channels.get(channel.channelId)?.pendingHTLCs).toHaveLength(0);
    expect(sendMessage).not.toHaveBeenCalled();
    await client.close();
  });

  it('OMN-194: a route timeout closer than the contest floor is rejected', async () => {
    const { client, channel } = multiHopSetup('ch-om194-floor-route');

    const result = (await client.payMultiHop({
      toPartyId: DAVE,
      amount: '100',
      tokenId: '0x00',
      hashlock: '0x' + '11'.repeat(32),
      expiryBlock: '10000',
      route: threeHopRoute(channel.channelId, [
        {},
        { timeoutBlock: '9000' },
        { timeoutBlock: '8900' },
      ]),
    })) as { success: boolean; errorCode: string; error: string };

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('ROUTE_EXPIRY_REJECTED');
    expect(result.error).toMatch(/below the 513-block contest floor/);
    expect(client.channels.get(channel.channelId)?.pendingHTLCs).toHaveLength(0);
    await client.close();
  });

  it('OMN-194: a valid explicit route timeout is kept', async () => {
    const { client, sendMessage, channel } = multiHopSetup('ch-om194-explicit');

    const result = (await client.payMultiHop({
      toPartyId: DAVE,
      amount: '100',
      tokenId: '0x00',
      hashlock: '0x' + '11'.repeat(32),
      expiryBlock: '10000',
      route: threeHopRoute(channel.channelId, [
        {},
        { timeoutBlock: '9000' },
        { timeoutBlock: '8000' },
      ]),
    })) as { status: string };

    expect(result.status).toBe('first-hop-accepted');
    expect(forwardTimeouts(sendMessage)).toEqual([9000n, 8000n]);
    await client.close();
  });

  it('OMN-193: a failure after the lock returns the htlc handle and refund record', async () => {
    const channelId = 'ch-om193-postlock';
    const swarm = {
      advertise: jest.fn(),
      connectToPeer: jest.fn(async () => ({
        sendMessage: async () => { throw new Error('transport down'); },
      }) as unknown as OmniaPeer),
      listenForChannels: jest.fn(() => () => {}),
      broadcast: jest.fn(async () => {}),
      close: jest.fn(async () => {}),
    } as unknown as OmniaSwarm;
    const channel = { ...activeChannel(), channelId, contestDelayBlocks: 256 } as OmniaChannel;
    const client = createOmniaRelayClient({
      swarm,
      channels: new Map([[channel.channelId, channel]]),
      signer,
      leaseProvider,
      chainProvider: {} as never,
      localParticipant: { partyId: 'alice', publicKeyDigest: ALICE, addressIndex: 0 },
    });

    const result = (await client.payMultiHop({
      toPartyId: DAVE,
      amount: '100',
      tokenId: '0x00',
      hashlock: '0x' + '11'.repeat(32),
      expiryBlock: '10000',
      route: threeHopRoute(channelId),
    })) as {
      success: boolean;
      errorCode: string;
      htlcId: string;
      firstHopChannelId: string;
      pendingRefunds: Array<{ channelId: string; htlcId: string; timeoutBlock: string }>;
    };

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('FORWARD_FAILED');
    expect(result.htlcId).toBeTruthy();
    expect(result.firstHopChannelId).toBe(channelId);
    expect(result.pendingRefunds).toEqual([
      expect.objectContaining({
        channelId,
        htlcId: result.htlcId,
        timeoutBlock: '10000',
      }),
    ]);
    // The lock is real: the handle points at a live pending HTLC.
    expect(client.channels.get(channelId)?.pendingHTLCs).toHaveLength(1);
    await client.close();
  });
});
