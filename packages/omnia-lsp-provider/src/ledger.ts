/**
 * Quote reservations (OMN-068).
 *
 * Admission validates a request against the manifest's advertised capacity, but
 * the manifest is static: without a ledger, N concurrent quotes each fit inside
 * capacity while their sum does not. The facade now reserves the provider-side
 * amount when it issues a quote, releases it on expiry or a failed open, and
 * consumes it atomically when a quote is redeemed.
 *
 * The in-memory ledger is the default. A production provider injects an
 * implementation backed by durable storage; the interface is intentionally
 * small so that the durable version can make `consume` a single transaction.
 */

export type QuoteReservationState = 'reserved' | 'committed' | 'released';

export interface OmniaLspQuoteReservation {
  quoteId: string;
  providerId: string;
  tokenId: string;
  /** Provider-side amount as quoted, decimal units. */
  amount: string;
  /** Provider-side amount in integer units (18 decimal places). */
  amountUnits: bigint;
  expiresAt: number;
  state: QuoteReservationState;
  /** Channel funded from this reservation (set when the open succeeds). */
  channelId?: string;
  updatedAt: number;
}

export type ConsumeReservationResult =
  /** The reservation existed, was live, and is now consumed. */
  | 'consumed'
  /** No reservation with this id was ever recorded. */
  | 'unknown'
  /** The reservation exists but its TTL has passed. */
  | 'expired'
  /** The reservation was already consumed or released. */
  | 'already-consumed';

export interface OmniaLspQuoteLedger {
  /** Record a reservation. Throws if the quoteId is already known. */
  reserve(entry: OmniaLspQuoteReservation): Promise<void> | void;
  /**
   * Atomically move a live reservation to consumed. `unknown` must be returned
   * when this ledger has no record, never an implicit success.
   */
  consume(quoteId: string, now?: number): Promise<ConsumeReservationResult> | ConsumeReservationResult;
  /** Free a reservation. No-op when unknown or already final. */
  release(quoteId: string, now?: number): Promise<void> | void;
  /**
   * OMN-148: bind a redeemed reservation to the channel it funded. A committed
   * reservation keeps counting toward capacity until that channel closes.
   */
  commit(quoteId: string, channelId: string, now?: number): Promise<void> | void;
  /**
   * R2-LSP-3 / R2-LSP-4: release the reservation bound to a closed channel.
   * Required, not optional: a ledger that cannot do this would silently keep
   * capacity committed after the provider proved the channel settled, which is
   * the leak `releaseChannel` exists to close. Callers fail closed when it is
   * missing (the facade checks at runtime as well as at the type level).
   */
  releaseChannel(channelId: string, now?: number): Promise<void> | void;
  /** Sum of live reservations for a token and provider, in integer units. */
  outstanding(tokenId: string, providerId: string, now?: number): Promise<bigint> | bigint;
  /**
   * R2-LSP-6: drop final or expired entries. Required, not optional: a durable
   * ledger only reclaims expired reservations here, and the facade calls it
   * before every reservation so an elapsed TTL cannot keep squatting rows.
   */
  prune(now?: number): Promise<void> | void;
}

/**
 * Default in-process ledger.
 *
 * Single-threaded JS makes the check-and-set inside `consume` atomic for one
 * process. It does not survive a restart — inject a durable ledger for that.
 */
export function createMemoryQuoteLedger(): OmniaLspQuoteLedger {
  const entries = new Map<string, OmniaLspQuoteReservation>();

  return {
    reserve(entry) {
      if (entries.has(entry.quoteId)) {
        throw new Error(`quote ${entry.quoteId} is already reserved`);
      }
      entries.set(entry.quoteId, { ...entry });
    },

    consume(quoteId, now = Date.now()) {
      const entry = entries.get(quoteId);
      if (!entry) return 'unknown';
      if (entry.state !== 'reserved') return 'already-consumed';
      if (entry.expiresAt <= now) return 'expired';
      // OMN-148: keep counting the commitment after redemption.
      entry.state = 'committed';
      entry.updatedAt = now;
      return 'consumed';
    },

    release(quoteId, now = Date.now()) {
      const entry = entries.get(quoteId);
      if (!entry) return;
      // A committed reservation with a channel is only released by that
      // channel closing; a failed open has no channel and may be freed.
      if (entry.state === 'reserved') {
        entry.state = 'released';
        entry.updatedAt = now;
      } else if (entry.state === 'committed' && !entry.channelId) {
        // OMN-185: a failed open did not fund anything; make the quote
        // redeemable again instead of burning it.
        entry.state = 'reserved';
        entry.updatedAt = now;
      }
    },

    commit(quoteId, channelId, now = Date.now()) {
      const entry = entries.get(quoteId);
      if (!entry || entry.state !== 'committed') return;
      entry.channelId = channelId;
      entry.updatedAt = now;
    },

    releaseChannel(channelId, now = Date.now()) {
      for (const entry of entries.values()) {
        if (entry.state !== 'committed' || entry.channelId !== channelId) continue;
        entry.state = 'released';
        entry.updatedAt = now;
      }
    },

    outstanding(tokenId, providerId, now = Date.now()) {
      let total = 0n;
      for (const entry of entries.values()) {
        if (entry.tokenId !== tokenId) continue;
        if (entry.providerId !== providerId) continue;
        if (entry.state === 'committed') {
          total += entry.amountUnits;
          continue;
        }
        if (entry.state !== 'reserved') continue;
        if (entry.expiresAt <= now) continue;
        total += entry.amountUnits;
      }
      return total;
    },

    prune(now = Date.now()) {
      for (const [id, entry] of entries) {
        if ((entry.state === 'reserved' && entry.expiresAt <= now) || entry.state === 'released') entries.delete(id);
      }
    },
  };
}
