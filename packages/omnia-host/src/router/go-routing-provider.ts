import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { ChannelGraphEdge, CrossTokenRoute, Route } from '@totemsdk/omnia-router';
import type { RouteQuery, RoutingProvider } from './routing-provider.js';

interface GoResponse {
  result?: Route | CrossTokenRoute | { ok: boolean } | null;
  error?: string;
}

export interface GoRoutingProviderOptions {
  /**
   * OMN-174: background graph writes are awaited and their failures surfaced
   * here (and on `lastWriteError`) instead of becoming unhandled rejections.
   */
  onError?: (error: Error) => void;
  /**
   * R2-HOST-12: per-call deadline in milliseconds. A router that never answers
   * (deadlock, wedged pipe, lost JSONL line) must fail the call, not suspend the
   * serialised write queue forever. Defaults to 10s.
   */
  callTimeoutMs?: number;
}

const DEFAULT_CALL_TIMEOUT_MS = 10_000;

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/** Optional phase-10 provider for a compiled Go router speaking JSONL over stdio. */
export class GoRoutingProvider implements RoutingProvider {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, { resolve: (value: GoResponse) => void; reject: (error: Error) => void }>();
  private nextId = 1;
  /** OMN-174: the edge set currently believed published, keyed by channel. */
  private published = new Map<string, ChannelGraphEdge[]>();
  /** Serialises graph writes so rebuilds cannot interleave or race a close. */
  private writes: Promise<void> = Promise.resolve();
  private closed = false;
  private lastWriteErrorValue?: Error;

  constructor(
    binaryPath = 'omnia-router',
    private readonly options: GoRoutingProviderOptions = {},
  ) {
    this.child = spawn(binaryPath, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = createInterface({ input: this.child.stdout });
    lines.on('line', (line) => {
      try {
        const response = JSON.parse(line) as GoResponse & { id?: number };
        const pending = response.id === undefined ? undefined : this.pending.get(response.id);
        if (!pending || response.id === undefined) return;
        this.pending.delete(response.id);
        pending.resolve(response);
      } catch (error) {
        for (const pending of this.pending.values()) pending.reject(error as Error);
        this.pending.clear();
      }
    });
    // OMN-174: a router crash must not take the host down. Pending calls are
    // rejected (their callers/queue handle it), the provider reports itself
    // unusable, and the failure is surfaced.
    const fail = (error: Error) => {
      this.closed = true;
      this.lastWriteErrorValue = error;
      this.options.onError?.(error);
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
      this.published = new Map();
    };
    this.child.once('error', (error) => fail(asError(error)));
    this.child.once('exit', (code) => fail(new Error(`Go router exited with code ${code ?? 'unknown'}`)));
  }

  /** Last graph-write or process failure, if any (OMN-174). */
  get lastWriteError(): Error | undefined {
    return this.lastWriteErrorValue;
  }

  /**
   * OMN-174: publish the *whole* edge set. A channel that is no longer routable
   * (closed, spliced, or dropped from the announcement set) is removed from the
   * Go graph instead of lingering forever, and each write is awaited so a
   * failure is reported rather than silently dropped.
   */
  rebuild(edges: Iterable<ChannelGraphEdge>): void {
    if (this.closed) return;
    const next = new Map<string, ChannelGraphEdge[]>();
    for (const edge of edges) {
      const current = next.get(edge.channelId) ?? [];
      current.push(edge);
      next.set(edge.channelId, current);
    }
    const removals = [...this.published.keys()].filter((channelId) => !next.has(channelId));
    const additions = [...next.values()].flat();
    this.published = next;
    this.writes = this.writes
      .then(async () => {
        for (const channelId of removals) {
          await this.write('removeChannel', { channelId });
        }
        for (const edge of additions) {
          await this.write('addChannel', this.wireEdge(edge));
        }
      })
      .catch((error: unknown) => {
        const failure = asError(error);
        this.lastWriteErrorValue = failure;
        // The Go graph is now unknown: forget what we believed was published so
        // the next rebuild republishes the full set.
        this.published = new Map();
        this.options.onError?.(failure);
      });
  }

  /** The Go wire format carries amounts as decimal strings (the fields are bigints here). */
  private wireEdge(edge: ChannelGraphEdge): Record<string, unknown> {
    return {
      channelId: edge.channelId,
      from: edge.from,
      to: edge.to,
      tokenId: edge.tokenId,
      availableBalance: edge.availableBalance.toString(),
      htlcCapacity: edge.htlcCapacity.toString(),
      feeRate: edge.feeRate.toString(),
    };
  }

  async getRoute(query: RouteQuery): Promise<Route | CrossTokenRoute | null> {
    if (this.closed) throw new Error('Go routing provider is closed');
    if (query.targetTokenId && query.targetTokenId !== query.tokenId) {
      // OMN-174: the Go router protocol has no cross-token route. Refuse the
      // query instead of silently returning a same-token route.
      throw new Error(
        'the Go router does not support cross-token routing (targetTokenId); '
        + 'use InProcessRoutingProvider for cross-token queries',
      );
    }
    const response = await this.call('findRoute', {
      from: query.from,
      to: query.to,
      amount: query.amount.toString(),
      tokenId: query.tokenId,
      maxHops: query.maxHops,
    });
    if (response.error) throw new Error(response.error);
    return (response.result as Route | CrossTokenRoute | null | undefined) ?? null;
  }

  close(): void {
    this.closed = true;
    this.published = new Map();
    // R2-HOST-12: a closed provider must settle every in-flight caller; the
    // process may not emit `exit` (killed pipe, embedder closing the stdio).
    for (const pending of this.pending.values()) {
      pending.reject(new Error('Go routing provider is closed'));
    }
    this.pending.clear();
    this.child.stdin.end();
    this.child.kill();
  }

  private async write(method: string, params: Record<string, unknown>): Promise<void> {
    const response = await this.call(method, params);
    if (response.error) throw new Error(`Go router ${method} failed: ${response.error}`);
  }

  private call(method: string, params: Record<string, unknown>): Promise<GoResponse> {
    if (this.closed) return Promise.reject(new Error('Go routing provider is closed'));
    const id = this.nextId++;
    const configured = this.options.callTimeoutMs;
    const timeoutMs = typeof configured === 'number' && Number.isFinite(configured) && configured > 0
      ? configured
      : DEFAULT_CALL_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>;
      const settle = {
        resolve: (value: GoResponse) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error: Error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      this.pending.set(id, settle);
      // R2-HOST-12: no response is a failure, not an infinite wait. The write
      // queue's `.catch` reports it through `onError`/`lastWriteError`, so a
      // hung router surfaces instead of silently freezing every later rebuild.
      timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        settle.reject(new Error(`Go router ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      try {
        this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch (error) {
        this.pending.delete(id);
        settle.reject(asError(error));
      }
    });
  }
}
