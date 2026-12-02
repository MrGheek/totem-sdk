/**
 * OMN-174 — the Go router provider must publish removals, forward cross-token
 * intent (or refuse it), handle a write/process failure instead of leaving an
 * unhandled rejection, and (R2-HOST-12) time out a call the router never answers.
 */

import { PassThrough } from 'node:stream';
import type { ChannelGraphEdge } from '@totemsdk/omnia-router';

const children: any[] = [];

jest.mock('node:child_process', () => ({
  spawn: jest.fn(() => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const handlers: Record<string, (arg?: unknown) => void> = {};
    const child: any = {
      stdin,
      stdout,
      stderr: new PassThrough(),
      _handlers: handlers,
      requests: [] as any[],
      kill: jest.fn(),
    };
    stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) {
        child.requests.push(JSON.parse(line));
      }
    });
    child.once = (event: string, callback: (arg?: unknown) => void) => {
      handlers[event] = callback;
      return child;
    };
    child.on = child.once;
    child.emitProcess = (event: string, arg?: unknown) => handlers[event]?.(arg);
    children.push(child);
    return child;
  }),
}));

// Imported after the mock so the provider receives the fake spawn.
import { GoRoutingProvider } from '../router/go-routing-provider.js';

const edge = (channelId: string, from: string, to: string): ChannelGraphEdge => ({
  channelId,
  from,
  to,
  tokenId: '0x00',
  availableBalance: 100n,
  htlcCapacity: 100n,
  feeRate: 0n,
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await wait(5);
  }
  throw new Error('condition not met before timeout');
}

/**
 * Act like a real router: answer every request as it arrives (the provider
 * awaits each write before sending the next one).
 */
function autoAnswer(
  child: any,
  answer: (request: any) => { result?: unknown; error?: string } = () => ({ result: { ok: true } }),
): () => void {
  const answered = new Set<number>();
  const timer = setInterval(() => {
    for (const request of child.requests) {
      if (request.id === undefined || answered.has(request.id)) continue;
      answered.add(request.id);
      const response = answer(request);
      const payload = response.error !== undefined
        ? { jsonrpc: '2.0', id: request.id, error: response.error }
        : { jsonrpc: '2.0', id: request.id, result: response.result };
      child.stdout.write(`${JSON.stringify(payload)}\n`);
    }
  }, 2);
  return () => clearInterval(timer);
}

describe('OMN-174 GoRoutingProvider', () => {
  beforeEach(() => {
    children.length = 0;
  });

  it('removes channels that are no longer routable', async () => {
    const provider = new GoRoutingProvider('omnia-router');
    const child = children[0];
    const stop = autoAnswer(child);
    try {
      provider.rebuild([edge('channel-a', 'alice', 'bob')]);
      await waitFor(() => child.requests.length >= 1);
      expect(child.requests[0]).toMatchObject({ method: 'addChannel', params: { channelId: 'channel-a' } });
      // Amounts cross the wire as decimal strings (the Go side parses strings).
      expect(child.requests[0].params).toMatchObject({ availableBalance: '100', htlcCapacity: '100' });

      // channel-a closed: the published set no longer contains it.
      provider.rebuild([edge('channel-b', 'alice', 'carol')]);
      await waitFor(() => child.requests.length >= 3);
      expect(child.requests[1]).toMatchObject({ method: 'removeChannel', params: { channelId: 'channel-a' } });
      expect(child.requests[2]).toMatchObject({ method: 'addChannel', params: { channelId: 'channel-b' } });

      // A full withdrawal removes the last channel too.
      provider.rebuild([]);
      await waitFor(() => child.requests.length >= 4);
      expect(child.requests[3]).toMatchObject({ method: 'removeChannel', params: { channelId: 'channel-b' } });
      await waitFor(() => child.requests.filter((r: any) => r.method === 'removeChannel').length === 2);
    } finally {
      stop();
      provider.close();
    }
  });

  it('refuses a cross-token route instead of silently serving a same-token one', async () => {
    const provider = new GoRoutingProvider('omnia-router');
    const child = children[0];
    try {
      await expect(provider.getRoute({
        from: 'alice',
        to: 'bob',
        amount: 10n,
        tokenId: '0x00',
        targetTokenId: '0x01',
      })).rejects.toThrow(/cross-token/);
      // The router was never asked a question it cannot answer.
      expect(child.requests).toHaveLength(0);

      // A same-token query is still forwarded.
      const stop = autoAnswer(child, () => ({ result: null }));
      try {
        const pending = provider.getRoute({ from: 'alice', to: 'bob', amount: 10n, tokenId: '0x00' });
        await waitFor(() => child.requests.length === 1);
        expect(child.requests[0]).toMatchObject({ method: 'findRoute' });
        await expect(pending).resolves.toBeNull();
      } finally {
        stop();
      }
    } finally {
      provider.close();
    }
  });

  it('surfaces a write failure instead of producing an unhandled rejection', async () => {
    const onError = jest.fn();
    const provider = new GoRoutingProvider('omnia-router', { onError });
    const child = children[0];
    let failed = false;
    const stop = autoAnswer(child, (request) => {
      if (!failed && request.method === 'addChannel') {
        failed = true;
        return { error: 'graph full' };
      }
      return { result: { ok: true } };
    });
    try {
      provider.rebuild([edge('channel-a', 'alice', 'bob')]);
      await waitFor(() => onError.mock.calls.length > 0);
      expect(provider.lastWriteError).toBeInstanceOf(Error);
      expect(String(provider.lastWriteError)).toMatch(/addChannel/);

      // A rebuild after the failure republishes the whole set (the diff base
      // was dropped, so nothing is silently assumed to be published).
      provider.rebuild([edge('channel-a', 'alice', 'bob')]);
      await waitFor(() => child.requests.filter((r: any) => r.method === 'addChannel').length === 2);
      await wait(20);
      expect(onError).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      provider.close();
    }
  });

  it('handles a router exit cleanly', async () => {
    const onError = jest.fn();
    const provider = new GoRoutingProvider('omnia-router', { onError });
    const child = children[0];
    try {
      provider.rebuild([edge('channel-a', 'alice', 'bob')]);
      await waitFor(() => child.requests.length === 1);
      child.emitProcess('exit', 1);
      await waitFor(() => onError.mock.calls.length > 0);
      expect(String(onError.mock.calls[0][0])).toMatch(/exited/);
      // The queued write failed and was captured — no unhandled rejection.
      await wait(20);
      expect(provider.lastWriteError).toBeInstanceOf(Error);
      await expect(provider.getRoute({
        from: 'alice', to: 'bob', amount: 1n, tokenId: '0x00',
      })).rejects.toThrow(/closed/);
    } finally {
      provider.close();
    }
  });

  // R2-HOST-12: a router that never answers must fail the call. Before the
  // timeout the serialised write queue awaited the unanswered request forever,
  // so every later rebuild was silently queued behind it and no error surfaced.
  it('times out an unanswered call so a hung router surfaces instead of freezing rebuilds', async () => {
    const onError = jest.fn();
    const provider = new GoRoutingProvider('omnia-router', { onError, callTimeoutMs: 40 });
    const child = children[0];
    // The request reaches the router; nothing ever answers it.
    try {
      provider.rebuild([edge('channel-a', 'alice', 'bob')]);
      await waitFor(() => child.requests.length === 1);
      await waitFor(() => onError.mock.calls.length > 0);
      expect(String(provider.lastWriteError)).toMatch(/addChannel.*timed out after 40ms/);
      await expect(provider.getRoute({
        from: 'alice', to: 'bob', amount: 1n, tokenId: '0x00',
      })).rejects.toThrow(/findRoute timed out after 40ms/);
    } finally {
      provider.close();
    }
  });
});
