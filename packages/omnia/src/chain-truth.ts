import { confirmationDepth } from '@totemsdk/core';
import { ELTOO_CONTEST_DELAY_BLOCKS } from './script.js';
import type { OmniaChannel } from './types.js';

/** Minimal structural view of a chain coin needed for confirmation checks. */
export interface ChainCoinView {
  /** Block height at which the coin was created. */
  created?: string | number;
}

/**
 * Block height at which a coin was created, or `null` when the provider does not
 * report a usable height.
 *
 * `mmrentry` is an MMR leaf index, not a block height — using it as a
 * confirmation height silently treats an unconfirmed coin as deeply confirmed.
 * Calling code must treat `null` as unconfirmed (fail closed).
 */
/** OMN-161: read a state port from either a port-object list or an index array. */
export function coinStateValue(
  coin: { state?: unknown[] } | null | undefined,
  port: number,
): string | null {
  const state = coin?.state;
  if (!Array.isArray(state)) return null;
  const portEntries = state.filter(
    (entry) => entry !== null && typeof entry === 'object' && 'port' in (entry as object),
  );
  if (portEntries.length > 0) {
    const match = portEntries.find((entry) => Number((entry as { port: unknown }).port) === port);
    if (!match) return null;
    const value = (match as { value?: unknown }).value;
    return value === undefined || value === null ? null : String(value);
  }
  const indexed = state[port];
  return indexed === undefined || indexed === null ? null : String(indexed);
}

export function coinCreatedBlock(coin: ChainCoinView | null | undefined): number | null {
  if (!coin || coin.created === undefined || coin.created === null) return null;
  const value = Number(coin.created);
  if (!Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

/**
 * Confirmation depth of a coin at `tipBlock`, or `null` when the depth cannot be
 * proven (missing/invalid creation height, or a future-dated coin).
 */
export function confirmationsAt(
  coin: ChainCoinView | null | undefined,
  tipBlock: number,
): number | null {
  // OMN-124: delegate to the shared chain-provider definition so every package
  // agrees at the boundary (a coin in its creation block has zero
  // confirmations).
  return confirmationDepth(coin?.created, tipBlock);
}

/**
 * The contest window this channel was actually opened with. The script embeds
 * `contestDelayBlocks`; settlement logic must use the same value rather than the
 * module default.
 */
export function channelContestDelay(channel: Pick<OmniaChannel, 'contestDelayBlocks'>): number {
  const delay = channel.contestDelayBlocks;
  if (typeof delay === 'number' && Number.isSafeInteger(delay) && delay >= 0) return delay;
  return ELTOO_CONTEST_DELAY_BLOCKS;
}
