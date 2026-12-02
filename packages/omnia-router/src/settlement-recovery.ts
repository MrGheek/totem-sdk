/**
 * Settlement recovery for write-ahead reveals (R2-CON-12).
 *
 * The executor journals a settlement **intent** before it calls `fulfillHTLC`
 * (the irreversible step) and promotes it with `recordSettled` afterwards. That
 * closes the crash window in which the fulfilled channel state was durable but
 * the settlement was not, which let a re-route lock and reveal the same
 * hashlock a second time.
 *
 * A crash can still land between the intent and the promotion, so a restarted
 * host must decide, for each intent, whether the reveal committed. The channel
 * state is the witness: `fulfillHTLC` leaves the HTLC in `pendingHTLCs` with
 * status `fulfilled`, while a refusal or a timeout leaves it `pending` or
 * `timed_out`. Nothing is guessed: an intent whose HTLC cannot be found stays
 * unresolved for an operator to inspect.
 */

import type { SettledSegment } from './durable-router-ledger.js';
import type { SettledSegmentSink } from './execute.js';
import type { RouterChannel } from './types.js';

export interface SettlementIntentReconciliation {
  /** Intents whose reveal is visible in the channel state; now settled. */
  promoted: SettledSegment[];
  /** Intents whose reveal never committed; safe to retry. */
  discarded: SettledSegment[];
  /** Intents that cannot be decided from the supplied channel view. */
  unresolved: SettledSegment[];
}

export interface ReconcileSettlementIntentsParams {
  /** The node's current channels (the routing view after a restart). */
  channels: Map<string, RouterChannel>;
  /** The router's durable ledger, or any sink with the same shape. */
  sink: Pick<SettledSegmentSink, 'listSettlementIntents' | 'recordSettled' | 'discardSettlement'>;
}

/**
 * Reconcile write-ahead settlement intents against the channel state.
 *
 * Call this once after a restart, before executing any route: an intent that is
 * left un-promoted is invisible to `isSettled`/`isSettledByHashlock`, so a
 * re-route would treat that hashlock as payable again.
 */
export async function reconcileSettlementIntents(
  params: ReconcileSettlementIntentsParams,
): Promise<SettlementIntentReconciliation> {
  const { channels, sink } = params;
  if (typeof sink.listSettlementIntents !== 'function') {
    throw new Error('settlement recovery requires a sink that lists write-ahead settlement intents');
  }

  const result: SettlementIntentReconciliation = { promoted: [], discarded: [], unresolved: [] };
  for (const intent of await sink.listSettlementIntents()) {
    const channel = channels.get(intent.channelId);
    if (!channel) {
      result.unresolved.push(intent);
      continue;
    }
    const htlc = channel.pendingHTLCs.find((candidate) => candidate.htlcId === intent.htlcId);
    if (!htlc) {
      // The HTLC was pruned or the channel was rebuilt: do not guess.
      result.unresolved.push(intent);
      continue;
    }
    if (htlc.status === 'fulfilled') {
      // The reveal committed; only its record was lost. `recordSettled`
      // replaces the intent with the immutable settled record.
      await sink.recordSettled(intent);
      result.promoted.push(intent);
      continue;
    }
    // Still pending (refused before commit) or timed out: nothing was revealed.
    await sink.discardSettlement?.(intent.channelId, intent.htlcId);
    result.discarded.push(intent);
  }
  return result;
}
