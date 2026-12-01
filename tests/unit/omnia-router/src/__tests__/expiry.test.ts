/**
 * OMN-198 — a swap hop's outbound channel contributes to the expiry plan.
 *
 * `SwapHop.channelId` mirrors the inbound channel, so a planner that reads only
 * `channelId` can miss the outbound channel's (larger) contest window and
 * collapse the post-swap gap to one block.
 */

import { hopTimeout, planRouteExpiry } from '../expiry.js';
import type { Route, RouterChannel, RoutingHop, SwapHop } from '../types.js';

const TOKEN_A = '0x00';
const TOKEN_B = '0xBBBB';

function channel(id: string, contestDelayBlocks?: number): RouterChannel {
  return {
    channelId: id,
    tokenId: TOKEN_A,
    parties: [
      { partyId: 'A', publicKeyDigest: 'pk-a', addressIndex: 0 },
      { partyId: 'B', publicKeyDigest: 'pk-b', addressIndex: 0 },
    ],
    balances: { A: 1_000n, B: 0n },
    pendingHTLCs: [],
    totalValue: 1_000n,
    currentSequence: 0,
    status: 'active',
    ...(contestDelayBlocks === undefined ? {} : { contestDelayBlocks }),
  };
}

function hop(channelId: string, from: string, to: string): RoutingHop {
  return { channelId, from, to, amount: 100n, tokenId: TOKEN_A };
}

function swapHop(inboundChannelId: string, outboundChannelId: string): SwapHop {
  return {
    isSwap: true,
    channelId: inboundChannelId,
    inboundChannelId,
    outboundChannelId,
    from: 'pk-a',
    to: 'pk-d',
    amount: 100n,
    amountIn: 100n,
    amountOut: 90n,
    tokenId: TOKEN_A,
    tokenIn: TOKEN_A,
    tokenOut: TOKEN_B,
    rate: '0.9',
  };
}

function route(hops: (RoutingHop | SwapHop)[]): Route {
  return { hops, totalFees: 0n, tokenIn: TOKEN_A, tokenOut: TOKEN_A, estimatedBlocks: hops.length * 2 };
}

describe('planRouteExpiry — swap hop channels (OMN-198)', () => {
  test('a swap hop contributes max(inbound, outbound) contest delay', () => {
    const channels = new Map<string, RouterChannel>([
      ['pre', channel('pre', 5)],
      ['in', channel('in', 10)],
      ['out', channel('out', 200)],
    ]);
    const plan = planRouteExpiry(
      channels,
      route([hop('pre', 'pk-a', 'pk-b'), swapHop('in', 'out')]),
      10_000n,
      3,
      { recoveryMarginBlocks: 1 },
    );

    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.plan.contestDelayBlocks).toBe(200n);
      // R2-RTR-1: the hop into the swap needs both windows (5 + 200) + margin.
      expect(plan.plan.delta).toBe(206n);
    }
  });

  test('the post-swap gap meets the outbound delay', () => {
    const channels = new Map<string, RouterChannel>([
      ['in', channel('in', 10)],
      ['out', channel('out', 200)],
    ]);
    const plan = planRouteExpiry(
      channels,
      route([swapHop('in', 'out')]),
      10_000n,
      2,
      { recoveryMarginBlocks: 0 },
    );

    expect(plan.ok).toBe(true);
    if (!plan.ok) return;

    // The swap locks inbound at position 0 and outbound at position 1.
    const inbound = hopTimeout(10_000n, plan.plan.delta, 0);
    const outbound = hopTimeout(10_000n, plan.plan.delta, 1);
    expect(inbound - outbound).toBeGreaterThanOrEqual(200n);
  });

  test('a single-token route uses the adjacent-pair contest sum', () => {
    const channels = new Map<string, RouterChannel>([
      ['c1', channel('c1', 64)],
      ['c2', channel('c2', 64)],
    ]);
    const plan = planRouteExpiry(
      channels,
      route([hop('c1', 'pk-a', 'pk-b'), hop('c2', 'pk-b', 'pk-c')]),
      10_000n,
      2,
      { recoveryMarginBlocks: 1 },
    );

    expect(plan.ok).toBe(true);
    // R2-RTR-1: the forwarder between c1 and c2 needs 64 + 64 + margin.
    if (plan.ok) expect(plan.plan.delta).toBe(129n);
  });

  test('R2-RTR-1: the planned delta satisfies the forwarder rule for mixed windows', () => {
    const channels = new Map<string, RouterChannel>([
      ['c1', channel('c1', 10)],
      ['c2', channel('c2', 300)],
      ['c3', channel('c3', 50)],
    ]);
    const plan = planRouteExpiry(
      channels,
      route([hop('c1', 'pk-a', 'pk-b'), hop('c2', 'pk-b', 'pk-c'), hop('c3', 'pk-c', 'pk-d')]),
      10_000n,
      3,
      { recoveryMarginBlocks: 1 },
    );

    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    // Every adjacent pair must clear contest(in) + contest(out) + margin.
    expect(plan.plan.delta).toBeGreaterThanOrEqual(10n + 300n + 1n);
    expect(plan.plan.delta).toBeGreaterThanOrEqual(300n + 50n + 1n);
  });

  test('a missing channel is an error, not a zero delay', () => {
    const channels = new Map<string, RouterChannel>([['in', channel('in', 10)]]);
    const plan = planRouteExpiry(
      channels,
      route([swapHop('in', 'out')]),
      10_000n,
      2,
      // A fallback is available but must not silently stand in for a channel
      // the router was supposed to hold.
      { defaultContestDelayBlocks: 256, recoveryMarginBlocks: 1 },
    );

    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.error).toMatch(/channel out is not in the routing view/);
  });

  test('a partial view can opt into the fallback (payer-side planning, OMN-193)', () => {
    const channels = new Map<string, RouterChannel>([['in', channel('in', 10)]]);
    const plan = planRouteExpiry(
      channels,
      route([swapHop('in', 'out')]),
      10_000n,
      2,
      { defaultContestDelayBlocks: 256, recoveryMarginBlocks: 1, allowUnknownChannels: true },
    );

    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.plan.contestDelayBlocks).toBe(256n);
      expect(plan.plan.delta).toBe(257n);
    }
  });

  test('a missing inbound channelId is also an error', () => {
    const channels = new Map<string, RouterChannel>([['out', channel('out', 10)]]);
    const plan = planRouteExpiry(channels, route([swapHop('in', 'out')]), 10_000n, 2);

    expect(plan.ok).toBe(false);
    if (!plan.ok) expect(plan.error).toMatch(/channel in is not in the routing view/);
  });
});
