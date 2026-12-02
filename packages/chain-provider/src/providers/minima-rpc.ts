/**
 * MinimaRpcProvider — thin wrapper over @totemsdk/minima-rpc.
 *
 * Units: the node reports `amount` as decimal MINIMA text (`"0.2"`), and this
 * provider passes it through unchanged. That is the `ChainStateProvider`
 * contract — every implementation returns node-native decimal text. Callers
 * that need integer base units (atoms) convert at their own boundary with
 * `amountToAtoms()` from `@totemsdk/core`.
 */

import type { MinimaRpcClient } from '@totemsdk/minima-rpc';
import { mapMinimaTransaction } from './transaction.js';
import type {
  ChainStateProvider,
  ChainTransaction,
  CoinsQuery,
  Coin,
  MMRProof,
  ChainTip,
  TokenInfo,
  TokenSearchQuery,
  AddressInfo,
  ExportedCoin,
  BroadcastResult,
  DepositVerifier,
  VerifyDepositParams,
  DepositVerification,
} from '../types.js';
import { depositAddressFor, evaluateDeposit, notFoundResult } from '../verify-deposit.js';

export class MinimaRpcProvider implements ChainStateProvider, DepositVerifier {
  constructor(private readonly client: MinimaRpcClient) {}

  async getCoins(query: CoinsQuery): Promise<Coin[]> {
    const result = await this.client.coins({
      address: query.address,
      tokenid: query.tokenId,
      sendable: query.sendable,
      relevant: query.relevant,
      coinid: query.coinId,
      megammr: query.megammr,
      ...(query.state ? { state: query.state } : {}),
    });
    return result as unknown as Coin[];
  }

  /** Native proof anchor: write the commitment into a state port on a dedicated coin. */
  async writeStateAnchor(params: {
    hash: string;
    port?: number;
    address?: string;
    amount?: string;
  }): Promise<{ txId: string; coinId?: string }> {
    const address = params.address ?? (await this.client.getAddress()).address;
    const port = params.port ?? 0;
    const sent = await this.client.send({
      address,
      amount: params.amount ?? '0.001',
      state: { [port]: params.hash },
      storestate: true,
    });
    if (!sent?.txpowid) throw new Error('node returned no txpowid');
    return { txId: sent.txpowid };
  }

  /** Native proof anchor: read the state coin back for tracking. */
  async readStateAnchor(params: { hash: string; port?: number }): Promise<Coin | null> {
    const coins = await this.getCoins({
      state: { [params.port ?? 0]: params.hash },
      relevant: true,
    });
    return coins[0] ?? null;
  }

  async getAddressInfo(address: string): Promise<AddressInfo | null> {
    const res = await this.client.addressInfo(address);
    if (!res?.publickey || !res?.script) return null;
    return { address, publickey: res.publickey, script: res.script };
  }

  async exportCoin(coinId: string): Promise<ExportedCoin | null> {
    const res = await this.client.coinExport(coinId);
    if (!res?.data) return null;
    return { coinid: coinId, data: res.data };
  }

  async getCoin(coinId: string): Promise<Coin | null> {
    // `coins` only returns wallet-relevant coins, so it never sees coins locked
    // to an app/channel script. `coinexport` is the chain-level primitive and is
    // the only reliable way to resolve an arbitrary coinid (see verifyDeposit).
    try {
      const exported = await this.client.coinExport(coinId);
      const coin = exported?.coinproof?.coin as unknown as Coin | undefined;
      if (coin) {
        return { ...coin, spent: (coin as { spent?: boolean }).spent === true };
      }
    } catch {
      // fall through to the wallet query
    }
    try {
      const coins = await this.getCoins({ coinId });
      return coins[0] ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Full transaction body by TxPoW id (OMN-074), via the node's `txpow` command.
   *
   * `txpow txpowid:<id>` returns the whole TxPoW including the transaction body,
   * which is what proves a coin was created by an expected transaction. Returns
   * null when the node does not know the id or the response has no body, so the
   * caller fails closed rather than trusting an unattributed coin.
   */
  async getTransaction(txpowid: string): Promise<ChainTransaction | null> {
    try {
      const raw = await this.client.runCommand('txpow', { txpowid });
      return mapMinimaTransaction(txpowid, raw);
    } catch {
      return null;
    }
  }

  /**
   * Authoritative live check via `coinexport` (the coinproof endpoint): returns
   * found/unspent/owned/token/amount + the full coin proof. `coincheck` on
   * totem-node wants a full proof payload rather than a coinid, so coinexport
   * is the canonical primitive (#3).
   */
  async verifyDeposit(params: VerifyDepositParams): Promise<DepositVerification> {
    try {
      const exported = await this.client.coinExport(params.coinId);
      const coin = exported?.coinproof?.coin as unknown as Coin | undefined;
      const spent = coin?.spent === true;
      if (!coin) {
        return notFoundResult(`coin ${params.coinId} not found on chain`);
      }
      return evaluateDeposit(coin, spent, params);
    } catch (error) {
      return {
        valid: false,
        exists: false,
        unspent: false,
        confirmed: false,
        ownedByOwner: false,
        tokenMatches: false,
        amountSufficient: false,
        reason: 'unable to reach chain provider',
        error,
      };
    }
  }

  depositAddressFor(lp: string, opts?: { poolId?: string; tokenId?: string }): string {
    return depositAddressFor(lp, opts);
  }

  /** MMR root at tip — the anchor peers verify offline proofs against. */
  async getMmrRoot(): Promise<string | null> {
    const info = await this.client.megammr();
    return info?.hash ?? null;
  }

  async getProof(coinId: string): Promise<MMRProof> {
    return this.client.mmrProof(coinId) as unknown as MMRProof;
  }

  /**
   * Current minimum TxPoW work from the tip block's Magic numbers (`magic`
   * command). This is the live target locally mined transactions must meet;
   * using it avoids hardcoding a difficulty that may be harder than the
   * network currently requires (or easier than it has drifted to).
   */
  async getMinTxPowWork(): Promise<string | null> {
    try {
      const info = await this.client.magic();
      return info?.lastblock?.currentmintxpowwork ?? null;
    } catch {
      return null;
    }
  }

  async getTip(): Promise<ChainTip> {
    return this.client.getTip() as unknown as ChainTip;
  }

  async getToken(tokenId: string): Promise<TokenInfo> {
    const tokens = await this.client.tokens(tokenId);
    if (!tokens || tokens.length === 0) {
      throw new Error(`Token not found: ${tokenId}`);
    }
    return tokens[0] as unknown as TokenInfo;
  }

  async searchTokens(query: TokenSearchQuery): Promise<TokenInfo[]> {
    const all = await this.client.tokens();
    let results = all as unknown as TokenInfo[];
    if (query.name) {
      const needle = query.name.toLowerCase();
      results = results.filter((t) => {
        const nameStr = JSON.stringify(t.name ?? '').toLowerCase();
        return nameStr.includes(needle);
      });
    }
    if (query.creatorAddress) {
      const addr = query.creatorAddress;
      results = results.filter((t) => {
        const desc = JSON.stringify(t.description ?? '');
        return desc.includes(addr);
      });
    }
    if (query.offset) results = results.slice(query.offset);
    if (query.limit) results = results.slice(0, query.limit);
    return results;
  }

  async getTokensByCreator(address: string): Promise<TokenInfo[]> {
    return this.searchTokens({ creatorAddress: address });
  }

  /**
   * Submit a raw transaction + witness via the node's explicit-mine path.
   *
   * `sendtransaction` only adds a pre-built TxPoW to the mempool; a TxPoW built
   * outside the node has a placeholder header (block number 0, block difficulty
   * MAX_HASH), which the node's block builder does not reliably promote. The
   * node's own `txnmine` builds the header with the real tip fields and mines
   * it. We then post that mined TxPoW with `sendtransaction`.
   *
   * TxnRow wire format (Java/C++): MiniString(id) || Transaction || Witness.
   */
  async submitTransaction(
    txBytes: Uint8Array,
    witnessBytes: Uint8Array,
    id: string = `omnia-${Date.now()}`,
  ): Promise<BroadcastResult> {
    try {
      const idBytes = new TextEncoder().encode(id);
      const len = idBytes.length;
      const prefix = new Uint8Array([
        (len >>> 24) & 0xff,
        (len >>> 16) & 0xff,
        (len >>> 8) & 0xff,
        len & 0xff,
      ]);
      const row = Buffer.concat([
        Buffer.from(prefix),
        Buffer.from(idBytes),
        Buffer.from(txBytes),
        Buffer.from(witnessBytes),
      ]);
      const mined = await this.client.txnMine({ data: Buffer.from(row).toString('hex') });
      if (!mined?.data) {
        return { success: false, message: 'txnmine returned no data' };
      }
      const posted = await this.client.sendTransaction(mined.data);
      return {
        success: true,
        txpowid: mined.txpowid ?? posted?.txpowid,
        message: 'submitted via txnmine + sendtransaction',
      };
    } catch (e) {
      return { success: false, message: String(e) };
    }
  }

  async broadcastTxPoW(txpowHex: string): Promise<BroadcastResult> {
    try {
      // `sendtransaction` submits a pre-mined TxPoW to the mempool where the
      // node mines it into a block. `txnminepost` only posts the TxPoW (via the
      // peer NIO path) and does not get it mined.
      const result = await this.client.sendTransaction(txpowHex);
      return {
        success: true,
        txpowid: result?.txpowid,
        message: 'broadcast via MinimaRpc sendtransaction',
      };
    } catch (e) {
      return { success: false, message: String(e) };
    }
  }
}
