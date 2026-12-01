/**
 * Per-hop HTLC expiry planning (OMN-081).
 *
 * The executor used to space consecutive deadlines one block apart
 * (`expiryBlock - i`), regardless of the channel's contest period. An
 * intermediary that needs to claim downstream and refund upstream therefore had
 * one block of slack to do it in.
 *
 * The spread is now derived from the channel's own script: each hop needs the
 * eltoo contest window (`contestDelayBlocks`, embedded in the funding script)
 * plus a recovery margin for confirmation, reorg and retry. Policy may *raise*
 * the delta but never lower it below the contest period, so a stale config
 * cannot reintroduce the defect.
 */
import type { Route, RouterChannel, RoutingHop, SwapHop } from './types.js';

export interface ExpiryPolicy {
  /**
   * Blocks added on top of the contest delay for confirmation/recovery.
   * Default 1.
   */
  recoveryMarginBlocks?: number;
  /**
   * Operator floor, in blocks per hop. Used only when it exceeds the derived
   * value — it cannot shrink the spread below a channel's contest period.
   */
  minHopExpiryDelta?: bigint;
  /**
   * Contest delay assumed for a channel that does not declare one. Default 0,
   * which reproduces the legacy one-block spread. Production hosts pass the
   * documented eltoo default (256) instead.
   */
  defaultContestDelayBlocks?: number;
  /**
   * Refuse to route through a channel with no declared contest delay rather
   * than assuming one. Default false.
   */
  requireContestDelay?: boolean;
  /** Current chain tip, when known, so the window can be checked. */
  tipBlock?: bigint;
  /** Blocks of headroom the earliest HTLC must keep above the tip. Default 0. */
  minLeadBlocks?: bigint;
  /**
   * Treat a channel that is absent from the routing view as carrying the
   * fallback delay instead of failing the plan (OMN-193).
   *
   * The router's executors always hold every channel, so they leave this off
   * and a missing channel is an error. A payer that only knows its own
   * channels (the relay client planning an onward route) enables it and
   * supplies {@link defaultContestDelayBlocks} for the hops it cannot see.
   * Default false.
   */
  allowUnknownChannels?: boolean;
}

export interface ExpiryPlan {
  /** Blocks between consecutive HTLC deadlines. */
  delta: bigint;
  /** Largest contest delay across the route's channels. */
  contestDelayBlocks: bigint;
  recoveryMarginBlocks: bigint;
  /** Deadline of the last lock (closest to the recipient). */
  earliest: bigint;
}

export type ExpiryPlanResult =
  | { ok: true; plan: ExpiryPlan }
  | { ok: false; error: string };

/**
 * Deadline of the `index`-th HTLC lock, counting from the payer.
 *
 * Timeouts decrease toward the recipient: the downstream HTLC expires first so
 * the intermediary can claim it before its own incoming HTLC becomes
 * refundable.
 */
export function hopTimeout(expiryBlock: bigint, delta: bigint, index: number | bigint): bigint {
  return expiryBlock - BigInt(index) * delta;
}

/**
 * Every channel a hop's HTLCs touch. A routing hop uses one channel. A swap hop
 * locks on its inbound and outbound channels, and only the former is stored in
 * `channelId` (OMN-198).
 */
function channelIdsOfHop(hop: RoutingHop | SwapHop): string[] {
  const ids: string[] = [];
  const add = (id: unknown): void => {
    if (typeof id === 'string' && id.length > 0 && !ids.includes(id)) ids.push(id);
  };
  add(hop.channelId);
  const swap = hop as SwapHop;
  if (swap.isSwap) {
    add(swap.inboundChannelId);
    add(swap.outboundChannelId);
  }
  return ids;
}

/**
 * Derive the expiry delta for a route and check it fits the requested window.
 *
 * `lockCount` is the number of HTLC locks the execution will place — one per
 * routing hop, two per swap hop — not the number of route hops.
 */
export function planRouteExpiry(
  channels: Map<string, RouterChannel>,
  route: Route,
  expiryBlock: bigint,
  lockCount: number,
  policy: ExpiryPolicy = {},
): ExpiryPlanResult {
  const errors: string[] = [];
  let contestDelayBlocks = 0n;
  const fallback = BigInt(Math.max(0, Math.trunc(policy.defaultContestDelayBlocks ?? 0)));

  const contestOf = (channelId: string): bigint => {
    const channel = channels.get(channelId);
    if (!channel) {
      // OMN-198: a route hop whose channel is not in the routing view cannot be
      // planned from a delay of zero. Fail closed unless the caller explicitly
      // allowed a partial view (the payer's own view, OMN-193).
      if (!policy.allowUnknownChannels) {
        errors.push(`channel ${channelId} is not in the routing view`);
        return 0n;
      }
      return fallback;
    }
    const declared = channel.contestDelayBlocks;
    if (declared === undefined) {
      if (policy.requireContestDelay) {
        errors.push(`channel ${channelId} does not declare contestDelayBlocks`);
        return 0n;
      }
      return fallback;
    }
    return BigInt(Math.max(0, Math.trunc(declared)));
  };

  // R2-RTR-1: the forwarder requires the gap between an incoming and an
  // outgoing timeout to cover BOTH channels' contest windows (it may have to
  // close one channel and still resolve the other). A planner that spaced hops
  // by a single contest window produced routes the first forwarder rejected.
  // Record each hop's worst contest window, then require the largest adjacent
  // pair plus the margin.
  const hopContests: bigint[] = [];
  for (const hop of route.hops) {
    // OMN-198: a swap hop has TWO channels. Its `channelId` is the inbound
    // channel; the outbound channel is only in `outboundChannelId`. Reading one
    // channel could miss the larger contest window and collapse the post-swap
    // gap. Both legs contribute their maximum.
    let hopMax = 0n;
    for (const channelId of channelIdsOfHop(hop)) {
      const value = contestOf(channelId);
      if (value > hopMax) hopMax = value;
    }
    hopContests.push(hopMax);
    if (hopMax > contestDelayBlocks) contestDelayBlocks = hopMax;
  }

  const recoveryMarginBlocks = BigInt(Math.max(0, Math.trunc(policy.recoveryMarginBlocks ?? 1)));
  let derived = contestDelayBlocks + recoveryMarginBlocks;
  for (let index = 1; index < hopContests.length; index += 1) {
    const pairGap = hopContests[index - 1]! + hopContests[index]! + recoveryMarginBlocks;
    if (pairGap > derived) derived = pairGap;
  }
  const floor = derived > 0n ? derived : 1n;
  const override = policy.minHopExpiryDelta ?? 0n;
  const delta = override > floor ? override : floor;

  const locks = Math.max(1, lockCount);
  const earliest = expiryBlock - BigInt(locks - 1) * delta;
  if (earliest < 1n) {
    errors.push(
      `expiry window ${expiryBlock.toString()} cannot fit ${locks} locks `
      + `at ${delta.toString()} blocks apart`,
    );
  }
  if (policy.tipBlock !== undefined) {
    const lead = policy.minLeadBlocks ?? 0n;
    if (earliest <= policy.tipBlock + lead) {
      errors.push(
        `earliest HTLC deadline ${earliest.toString()} does not clear the tip `
        + `${policy.tipBlock.toString()} by ${lead.toString()} blocks`,
      );
    }
  }

  if (errors.length > 0) return { ok: false, error: errors.join('; ') };
  return {
    ok: true,
    plan: { delta, contestDelayBlocks, recoveryMarginBlocks, earliest },
  };
}
