import type { ChainStateProvider, ChainTip } from '@totemsdk/chain-provider';
import { MinimaRpcProvider, confirmationDepth } from '@totemsdk/chain-provider';
import { createMinimaRpcClient, type MinimaRpcClient } from '@totemsdk/minima-rpc';

export interface TotemNodeAdapterOptions {
  host: string;
  port: number;
  password?: string;
  ssl?: boolean;
  pollIntervalMs?: number;
  provider?: ChainStateProvider;
  client?: MinimaRpcClient;
}

export interface ConfirmationOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  minConfirmations?: number;
}

export interface TotemNodeAdapter extends ChainStateProvider {
  getMode(): Promise<string | undefined>;
  /** Hash of block 0, used to reject a host pointed at the wrong chain. */
  getGenesisHash(): Promise<string | undefined>;
  /**
   * Sign arbitrary data with a wallet key (`sign publickey:<0x> data:<0x>`).
   * Used to produce the funding witness signature: createChannel builds the
   * funding digest, and this signs it with the funding coin's key.
   */
  signData(pubkeyHex: string, dataHex: string): Promise<string>;
  waitForConfirmation(coinId: string, options?: ConfirmationOptions): Promise<void>;
  subscribe(listener: (tip: ChainTip) => void): () => void;
  close(): void;
}

export function createTotemNodeAdapter(options: TotemNodeAdapterOptions): TotemNodeAdapter {
  const client = options.client ?? createMinimaRpcClient({
    host: options.host,
    port: options.port,
    password: options.password,
    ssl: options.ssl ?? false,
  });
  const provider = options.provider ?? new MinimaRpcProvider(client);
  const listeners = new Set<(tip: ChainTip) => void>();
  const pollIntervalMs = options.pollIntervalMs ?? 5_000;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  /** Set when a poll is already scheduled/running, so subscribe() cannot double-schedule. */
  let pollScheduled = false;

  const schedule = (): void => {
    if (stopped || listeners.size === 0 || pollScheduled) return;
    pollScheduled = true;
    timer = setTimeout(() => {
      pollScheduled = false;
      timer = undefined;
      void poll();
    }, pollIntervalMs);
  };

  async function poll(): Promise<void> {
    if (stopped || listeners.size === 0) return;
    // OMN-180: the loop is fire-and-forget, so any rejection here was an
    // unhandled rejection that terminated the process (Node's default) whenever
    // anything subscribed to tip updates. Provider errors are logged, listener
    // errors are isolated, and the loop always keeps scheduling.
    try {
      const tip = await provider.getTip();
      for (const listener of [...listeners]) {
        try {
          listener(tip);
        } catch (error) {
          console.error(
            '[omnia-host] chain tip listener failed:',
            error instanceof Error ? error.message : String(error),
          );
        }
      }
    } catch (error) {
      console.error(
        '[omnia-host] chain tip poll failed:',
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      // schedule() re-arms only while someone is listening and we are not stopped;
      // the fixed interval means a persistent failure is retried, not spun on.
      schedule();
    }
  }

  return {
    getCoins: (query) => provider.getCoins(query),
    ...(provider.getAddressInfo
      ? { getAddressInfo: (address: string) => provider.getAddressInfo!(address) }
      : {}),
    ...(provider.exportCoin
      ? { exportCoin: (coinId: string) => provider.exportCoin!(coinId) }
      : {}),
    // Settlement inclusion and splice lineage both need the transaction body.
    // Without it the caller can only fall back to "a coin exists at the payout
    // address", which is not evidence that the transaction happened.
    ...(provider.getTransaction
      ? { getTransaction: (txpowId: string) => provider.getTransaction!(txpowId) }
      : {}),
    getCoin: async (coinId) => {
      const coin = await provider.getCoin(coinId);
      if (!coin) return null;
      // R2-SIGN-4: a v2 Omnia funding coin pins its channel domain in
      // STATE(103)/STATE(101). Those live on the coin body, so a hosted or
      // proxied provider must forward `state` unchanged. If the coin says it
      // stores state but the response has none, the projection dropped it —
      // say so instead of letting the acceptor report a coin from "another
      // channel" or a malformed proposal.
      if (coin.storestate === true && coin.state === undefined) {
        throw new Error(
          `chain provider returned coin ${coinId} without its stored state; `
          + 'hosted/proxied providers must forward coin.state (STATE(101)/STATE(103))',
        );
      }
      return coin;
    },
    getProof: (coinId) => provider.getProof(coinId),
    getTip: () => provider.getTip(),
    getToken: (tokenId) => provider.getToken(tokenId),
    searchTokens: (query) => provider.searchTokens(query),
    getTokensByCreator: (address) => provider.getTokensByCreator(address),
    broadcastTxPoW: (txpowHex) => provider.broadcastTxPoW(txpowHex),
    getMinTxPowWork: () =>
      provider.getMinTxPowWork ? provider.getMinTxPowWork() : Promise.resolve(null),
    ...(provider.submitTransaction && process.env.OMNIA_CHAIN_NO_TXNMINE !== '1'
      ? { submitTransaction: provider.submitTransaction.bind(provider) }
      : {}),

    async getMode(): Promise<string | undefined> {
      const result = await client.runCommand('getmode');
      if (!result || typeof result !== 'object') return undefined;
      const mode = (result as { mode?: unknown }).mode;
      return typeof mode === 'string' ? mode : undefined;
    },

    async getGenesisHash(): Promise<string | undefined> {
      const result = await client.runCommand('getblockhash', { height: 0 });
      if (typeof result === 'string') return result;
      if (result && typeof result === 'object') {
        const value = (result as { hash?: unknown; response?: unknown }).hash
          ?? (result as { response?: unknown }).response;
        if (typeof value === 'string') return value;
      }
      return undefined;
    },

    async signData(pubkeyHex: string, dataHex: string): Promise<string> {
      const result = await client.runCommand('sign', { publickey: pubkeyHex, data: dataHex });
      const unwrap = (v: unknown): string | undefined => {
        if (typeof v === 'string') return v;
        if (v && typeof v === 'object' && typeof (v as { response?: unknown }).response === 'string') {
          return (v as { response: string }).response;
        }
        return undefined;
      };
      const sig = unwrap(result) ?? unwrap((result as { response?: unknown } | undefined)?.response);
      if (!sig) throw new Error('signData: unexpected node response');
      return sig;
    },

    async waitForConfirmation(coinId, confirmationOptions = {}): Promise<void> {
      const timeoutMs = confirmationOptions.timeoutMs ?? 120_000;
      const interval = confirmationOptions.pollIntervalMs ?? pollIntervalMs;
      // OMN-211: `minConfirmations` was declared and ignored, so a depth-0 coin
      // resolved immediately. Use the shared depth definition (tip - created)
      // and require the requested depth; the default is one confirmation.
      const required = confirmationOptions.minConfirmations ?? 1;
      if (!Number.isSafeInteger(required) || required < 0) {
        throw new Error(`minConfirmations must be a non-negative integer; received ${required}`);
      }
      const deadline = Date.now() + timeoutMs;
      let lastDepth: number | null = null;
      while (Date.now() < deadline) {
        const coin = await provider.getCoin(coinId);
        if (coin && !coin.spent) {
          if (required === 0) return;
          try {
            const tip = await provider.getTip();
            lastDepth = confirmationDepth(coin.created, tip.block);
          } catch {
            // A tip read failure is not confirmation evidence; retry.
            lastDepth = null;
          }
          if (lastDepth !== null && lastDepth >= required) return;
        }
        await new Promise((resolve) => setTimeout(resolve, interval));
      }
      const observed = lastDepth === null ? 'depth unknown' : `depth ${lastDepth}`;
      throw new Error(
        `Timed out waiting for coin confirmation: ${coinId} (needs ${required} confirmation(s), observed ${observed})`,
      );
    },

    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) {
        if (!stopped) {
          void poll();
        }
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && timer) {
          clearTimeout(timer);
          timer = undefined;
          pollScheduled = false;
        }
      };
    },

    close() {
      stopped = true;
      listeners.clear();
      if (timer) clearTimeout(timer);
      timer = undefined;
      pollScheduled = false;
    },
  };
}
