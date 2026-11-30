/**
 * Idempotent request/reply support for peer proposals.
 *
 * A requester resends a proposal when the transport reconnects (the proposal or
 * its reply may have been lost). The responder must then:
 *   - never sign/allocate a second time for the same logical request, and
 *   - return the exact same reply so the requester sees a consistent result.
 *
 * Keyed by `(peer, type, kind, channelId, nonce)` — OMN-181: a peer is part of
 * the key. Without it one connected peer could occupy a `(type, channelId,
 * nonce)` slot and another counterparty's legitimate request would receive the
 * first peer's reply without ever reaching a handler.
 *
 * OMN-181: negative replies are never cached either. An ERROR is not a durable
 * outcome — it must not be replayed to a retry after the transient cause (or
 * the authorization) has changed.
 *
 * Concurrent duplicates await the in-flight execution instead of starting a
 * second one, per peer.
 */

export interface ReplyCacheKeyParts {
  /** Authenticated peer identity (pubkey/publicKeyDigest) or a per-peer fallback id. */
  peer: string;
  type: string;
  channelId: string;
  nonce: number | undefined;
  kind?: string;
}

function isNegativeReply(reply: unknown): boolean {
  return Boolean(reply && typeof reply === 'object' && (reply as { type?: unknown }).type === 'ERROR');
}

export class ReplyCache {
  private readonly _replies = new Map<string, { reply: unknown; at: number }>();
  private readonly _inFlight = new Map<string, Promise<unknown>>();

  constructor(
    private readonly _maxEntries = 512,
    private readonly _ttlMs = 10 * 60_000,
  ) {}

  /**
   * Build a cache key. `peer` is first so an unkeyed call cannot accidentally
   * share an entry across peers by omitting the last argument.
   */
  key(peer: string, type: string, channelId: string, nonce: number | undefined, kind?: string): string {
    return [peer ?? '', type, kind ?? '', channelId, nonce ?? ''].join(':');
  }

  /** Structured alternative to {@link key}. */
  keyOf(parts: ReplyCacheKeyParts): string {
    return this.key(parts.peer, parts.type, parts.channelId, parts.nonce, parts.kind);
  }

  async run<T>(key: string, fn: () => Promise<T | null>): Promise<T | null> {
    const cached = this._replies.get(key);
    if (cached) {
      if (Date.now() - cached.at < this._ttlMs) return cached.reply as T;
      this._replies.delete(key);
    }

    const inFlight = this._inFlight.get(key);
    if (inFlight) return inFlight as Promise<T | null>;

    const promise = (async () => {
      try {
        const reply = await fn();
        // OMN-181: never replay an ERROR (or a handler that produced nothing).
        if (reply !== null && reply !== undefined && !isNegativeReply(reply)) {
          this._replies.set(key, { reply, at: Date.now() });
          this._evict();
        }
        return reply;
      } finally {
        this._inFlight.delete(key);
      }
    })();

    this._inFlight.set(key, promise as Promise<unknown>);
    return promise;
  }

  private _evict(): void {
    while (this._replies.size > this._maxEntries) {
      const oldest = this._replies.keys().next().value;
      if (oldest === undefined) break;
      this._replies.delete(oldest);
    }
  }
}
