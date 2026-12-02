/**
 * OMN-180 — the tip polling loop must never produce an unhandled rejection.
 * OMN-211 — waitForConfirmation must honour minConfirmations (shared depth).
 */

import type { ChainCoinView, ChainStateProvider, ChainTip } from '@totemsdk/chain-provider';
import { createTotemNodeAdapter } from '../chain/totem-node-adapter.js';

const tip = (block: number): ChainTip => ({ block, hash: '0x' + block.toString(16).padStart(64, '0') });

function coin(created: string, spent = false): ChainCoinView {
  return {
    coinid: 'coin-1',
    amount: '1',
    address: 'MxCOIN',
    tokenid: '0x00',
    spent,
    created,
    mmrentry: '1',
  } as ChainCoinView;
}

function provider(overrides: Partial<ChainStateProvider> = {}): ChainStateProvider {
  return {
    getCoins: jest.fn(async () => []),
    getCoin: jest.fn(async () => coin('1')),
    getProof: jest.fn(async () => ({ coinid: 'coin-1', data: null })) as never,
    getTip: jest.fn(async () => tip(10)),
    getToken: jest.fn(),
    searchTokens: jest.fn(async () => []),
    getTokensByCreator: jest.fn(async () => []),
    broadcastTxPoW: jest.fn(async () => ({ success: true })),
    ...overrides,
  } as unknown as ChainStateProvider;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('OMN-180 chain adapter polling', () => {
  it('survives a rejecting getTip and keeps polling', async () => {
    let calls = 0;
    const getTip = jest.fn(async () => {
      calls += 1;
      if (calls <= 3) throw new Error('RPC unavailable');
      return tip(10);
    });
    const adapter = createTotemNodeAdapter({
      host: '127.0.0.1',
      port: 1,
      provider: provider({ getTip }),
      pollIntervalMs: 5,
    } as never);
    const seen: number[] = [];
    const unsubscribe = adapter.subscribe((t) => seen.push(t.block));
    try {
      await wait(120);
      // The loop kept scheduling after four failures and delivered the tip.
      expect(getTip.mock.calls.length).toBeGreaterThan(3);
      expect(seen[0]).toBe(10);
      expect(seen.every((block) => block === 10)).toBe(true);
    } finally {
      unsubscribe();
      adapter.close();
    }
  });

  it('isolates a throwing listener so other listeners still receive the tip', async () => {
    const adapter = createTotemNodeAdapter({
      host: '127.0.0.1',
      port: 1,
      provider: provider(),
      pollIntervalMs: 5,
    } as never);
    const seen: number[] = [];
    const unsubscribeBad = adapter.subscribe(() => {
      throw new Error('listener exploded');
    });
    const unsubscribeGood = adapter.subscribe((t) => seen.push(t.block));
    try {
      await wait(50);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen[0]).toBe(10);
    } finally {
      unsubscribeBad();
      unsubscribeGood();
      adapter.close();
    }
  });

  it('stops polling cleanly on close', async () => {
    const getTip = jest.fn(async () => tip(10));
    const adapter = createTotemNodeAdapter({
      host: '127.0.0.1',
      port: 1,
      provider: provider({ getTip }),
      pollIntervalMs: 5,
    } as never);
    adapter.subscribe(() => undefined);
    await wait(20);
    adapter.close();
    const afterClose = getTip.mock.calls.length;
    await wait(40);
    expect(getTip.mock.calls.length).toBe(afterClose);
  });
});

describe('OMN-211 waitForConfirmation honours minConfirmations', () => {
  it('does not resolve a depth-0 coin with minConfirmations 1', async () => {
    const getCoin = jest.fn(async () => coin('10'));
    const adapter = createTotemNodeAdapter({
      host: '127.0.0.1',
      port: 1,
      provider: provider({ getCoin: getCoin as never, getTip: async () => tip(10) }),
    } as never);
    try {
      await expect(adapter.waitForConfirmation('coin-1', {
        minConfirmations: 1,
        timeoutMs: 40,
        pollIntervalMs: 5,
      })).rejects.toThrow(/needs 1 confirmation/);
      expect(getCoin.mock.calls.length).toBeGreaterThan(1);
    } finally {
      adapter.close();
    }
  });

  it('resolves once the depth reaches the threshold', async () => {
    let block = 10;
    const getCoin = jest.fn(async () => coin('10'));
    const adapter = createTotemNodeAdapter({
      host: '127.0.0.1',
      port: 1,
      provider: provider({ getCoin: getCoin as never, getTip: async () => tip(block) }),
    } as never);
    setTimeout(() => { block = 12; }, 15);
    try {
      await expect(adapter.waitForConfirmation('coin-1', {
        minConfirmations: 2,
        timeoutMs: 2_000,
        pollIntervalMs: 5,
      })).resolves.toBeUndefined();
    } finally {
      adapter.close();
    }
  });

  it('accepts a depth-0 coin when zero confirmations are requested', async () => {
    const adapter = createTotemNodeAdapter({
      host: '127.0.0.1',
      port: 1,
      provider: provider(),
    } as never);
    try {
      await expect(adapter.waitForConfirmation('coin-1', {
        minConfirmations: 0,
        timeoutMs: 50,
        pollIntervalMs: 5,
      })).resolves.toBeUndefined();
    } finally {
      adapter.close();
    }
  });

  it('keeps the timeout when the coin never appears', async () => {
    const adapter = createTotemNodeAdapter({
      host: '127.0.0.1',
      port: 1,
      provider: provider({ getCoin: async () => null }),
    } as never);
    try {
      await expect(adapter.waitForConfirmation('missing', {
        minConfirmations: 1,
        timeoutMs: 30,
        pollIntervalMs: 5,
      })).rejects.toThrow(/Timed out waiting for coin confirmation/);
    } finally {
      adapter.close();
    }
  });
});

describe('OMN-166 chain adapter transaction bodies', () => {
  it('forwards getTransaction when the provider implements it', async () => {
    const body = {
      txpowid: '0xtx',
      inputs: [{ coinId: '0x01' }],
      outputs: [{ address: 'MxFUND', amount: '1000', tokenId: '0x00' }],
    };
    const getTransaction = jest.fn(async () => body);
    const adapter = createTotemNodeAdapter({
      host: '127.0.0.1',
      port: 1,
      provider: provider({ getTransaction }),
    } as never);
    try {
      await expect(adapter.getTransaction!('0xtx')).resolves.toBe(body);
      expect(getTransaction).toHaveBeenCalledWith('0xtx');
    } finally {
      adapter.close();
    }
  });

  it('omits getTransaction when the provider cannot serve it', () => {
    const adapter = createTotemNodeAdapter({
      host: '127.0.0.1',
      port: 1,
      provider: provider(),
    } as never);
    try {
      expect(adapter.getTransaction).toBeUndefined();
    } finally {
      adapter.close();
    }
  });

  // ── R2-SIGN-4 ──────────────────────────────────────────────────────────────
  it('forwards coin.state and names a provider that dropped it', async () => {
    const withState = {
      ...coin('1'),
      storestate: true,
      state: [{ port: 103, value: '0xabc' }],
    } as unknown as ChainCoinView;
    const good = createTotemNodeAdapter({
      host: '127.0.0.1',
      port: 1,
      provider: provider({ getCoin: jest.fn(async () => withState) }),
    } as never);
    try {
      const fetched = await good.getCoin('coin-1');
      expect(fetched?.state).toEqual([{ port: 103, value: '0xabc' }]);
    } finally {
      good.close();
    }

    const dropped = createTotemNodeAdapter({
      host: '127.0.0.1',
      port: 1,
      provider: provider({
        getCoin: jest.fn(async () => ({ ...coin('1'), storestate: true } as unknown as ChainCoinView)),
      }),
    } as never);
    try {
      await expect(dropped.getCoin('coin-1')).rejects.toThrow(/without its stored state/);
    } finally {
      dropped.close();
    }
  });
});
