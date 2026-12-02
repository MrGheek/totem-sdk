/**
 * @totemsdk/chain-provider — shared types and ChainStateProvider interface
 */

export interface CoinsQuery {
  address?: string;
  tokenId?: string;
  sendable?: boolean;
  relevant?: boolean;
  coinId?: string;
  megammr?: boolean;
  /** Match a coin state port/value (per-coin namespace). */
  state?: Record<string, unknown>;
}

export interface Coin {
  coinid: string;
  /**
   * Coin amount exactly as the node reports it: decimal MINIMA text (e.g.
   * `"0.2"`). Every provider returns this form. Convert with
   * `amountToAtoms()` from `@totemsdk/core` where integer base units are
   * required; never assume atoms or a JS number.
   */
  amount: string;
  address: string;
  miniaddress?: string;
  tokenid: string;
  token?: unknown;
  storestate?: boolean;
  state?: unknown[];
  spent?: boolean;
  mmrentry?: string;
  created?: string;
}

export interface MMRProof {
  coinid: string;
  data: unknown;
}

export interface ChainTip {
  block: number;
  hash: string;
  time?: string;
}

export interface TokenInfo {
  tokenid: string;
  name: Record<string, unknown>;
  total?: string;
  confirmed?: string;
  sendable?: string;
  coins?: number;
  script?: string;
  description?: unknown;
}

export interface TokenSearchQuery {
  name?: string;
  category?: string[];
  creatorAddress?: string;
  limit?: number;
  offset?: number;
}

export interface BroadcastResult {
  txpowid?: string;
  success: boolean;
  message?: string;
}

/**
 * Inputs for a live deposit-funding check. "Verified" here means a check against
 * on-chain truth (unspent coin owned by the LP for the claimed token+amount) —
 * never a declared string on a record.
 */
export interface VerifyDepositParams {
  /** Coin spendable as the funding source. */
  coinId: string;
  /** Address that must own the coin (Mx form; 0x-hex roots are normalized against). */
  ownerAddress: string;
  /** Required token ID; omit to accept base MINIMA. */
  tokenId?: string;
  /** Claimed funding amount (decimal string); coin.amount must be >= this. */
  claimedAmount?: string;
  /** When true, only chain-confirmed coins pass (mmrentry != '0'). */
  requireConfirmed?: boolean;
  /**
   * OMN-054: required confirmation depth. Needs `chainTip` to compute
   * `tip - created + 1`; when depth cannot be established the check fails.
   */
  minConfirmations?: number;
  /** Authoritative chain tip, required with `minConfirmations`. */
  chainTip?: number;
}

/** Granular result of a deposit-funding check. `valid` is the all-gates AND. */
export interface DepositVerification {
  valid: boolean;
  exists: boolean;
  /** Coin exists and is not spent (on-chain confirm, not declared). */
  unspent: boolean;
  /** Coin is confirmed on-chain (not a mempool entry). */
  confirmed: boolean;
  /** Coin address equals the claimed owner (Mx or 0x-root form). */
  ownedByOwner: boolean;
  /** Coin tokenid matches the requested token (or base token when none given). */
  tokenMatches: boolean;
  /** Coin amount covers the claimed amount. */
  amountSufficient: boolean;
  /** Observed confirmation depth when it could be computed (OMN-054). */
  confirmations?: number;
  reason?: string;
  /** The coin as observed on-chain. */
  coin?: Coin;
  error?: unknown;
}

/**
 * A chunk-based MMR proof (legacy Minima shape), i.e. the sibling hashes
 * between a leaf and the root. Matches `@totemsdk/core` `MMRProof`.
 */
export interface MmrChunkProof {
  chunks: Array<{
    isLeft: boolean;
    mmrData: { data: Uint8Array; value: bigint };
  }>;
}

/** Address-derivation policy for LP funding deposits. */
export interface DepositAddressOptions {
  poolId?: string;
  tokenId?: string;
}

/**
 * Optional funding-truth extension port. Providers that can attest deposits
 * implement this; `withDepositVerifier(provider)` provides a default that uses
 * the base provider's `getCoin` for the live path.
 */
export interface DepositVerifier {
  verifyDeposit(params: VerifyDepositParams): Promise<DepositVerification>;
  /** Deterministic deposit address the LP funds the pool/channel from. */
  depositAddressFor(lp: string, opts?: DepositAddressOptions): string;
  /** Chain MMR root for offline proof verification; null when unavailable. */
  getMmrRoot(): Promise<string | null>;
  /** Offline (root-anchored) proof check; falls back to the live path when absent. */
  verifyMmrDeposit?(params: {
    leafPubkey: Uint8Array;
    proof: MmrChunkProof;
    expectedRoot: Uint8Array;
  }): Promise<boolean>;
}

export interface AddressInfo {
  address: string;
  publickey: string;
  script: string;
}

/**
 * A transaction body resolved from the chain (OMN-074).
 *
 * Only the fields needed to prove provenance are modelled: which coins the
 * transaction spent and which outputs it created. A caller that needs byte
 * fidelity should use `minima-rpc` directly.
 */
export interface ChainTransaction {
  txpowid: string;
  /** Block height when the node reports the containing block. */
  block?: number;
  inputs: Array<{
    coinId: string;
    address?: string;
    amount?: string;
    tokenId?: string;
  }>;
  outputs: Array<{
    coinId?: string;
    address: string;
    amount: string;
    tokenId?: string;
  }>;
}

export interface ExportedCoin {
  coinid: string;
  data: string;
}

export interface StateAnchorPort {
  /** Write a 32-byte commitment into a state port on a dedicated anchor coin. */
  writeStateAnchor(params: {
    hash: string;
    port?: number;
    address?: string;
    amount?: string;
  }): Promise<{ txId: string; coinId?: string }>;
  /** Find the anchor coin carrying `hash` at `port`. */
  readStateAnchor(params: { hash: string; port?: number }): Promise<Coin | null>;
}

export interface ChainStateProvider extends Partial<StateAnchorPort> {
  getCoins(query: CoinsQuery): Promise<Coin[]>;
  /**
   * Ownership material for an address (public key + address script). Required to
   * build a funding witness for a coin the caller owns.
   */
  getAddressInfo?(address: string): Promise<AddressInfo | null>;
  /**
   * Serialized coin proof (Minima `coinexport`) for a specific coin id. Required
   * to assemble the funding input proof. Never expose this over a remote control
   * plane; it is caller-side material.
   */
  exportCoin?(coinId: string): Promise<ExportedCoin | null>;
  getCoin(coinId: string): Promise<Coin | null>;
  getProof(coinId: string): Promise<MMRProof>;
  getTip(): Promise<ChainTip>;
  /**
   * Full transaction body by TxPoW id (OMN-074). Used to prove that a coin was
   * created by an expected transaction — for example that a splice successor is
   * an output of the splice that named it.
   *
   * Optional: a provider that cannot serve transaction bodies leaves this
   * undefined, and callers that need provenance must fail closed rather than
   * assume the coin is legitimate. `MinimaRpcProvider` (any Minima/hawk node,
   * via the `txpow` command) and `HostedProvider` (Axia) implement it.
   */
  getTransaction?(txpowid: string): Promise<ChainTransaction | null>;
  getToken(tokenId: string): Promise<TokenInfo>;
  searchTokens(query: TokenSearchQuery): Promise<TokenInfo[]>;
  getTokensByCreator(address: string): Promise<TokenInfo[]>;
  broadcastTxPoW(txpowHex: string): Promise<BroadcastResult>;
  /**
   * Live minimum TxPoW work (32-byte hex target) from the node's Magic numbers.
   * Optional: providers that cannot read it let callers fall back to the
   * protocol default. Used to mine transactions to the current network target.
   */
  getMinTxPowWork?(): Promise<string | null>;
  /**
   * Submit a raw transaction + witness through the node's explicit-mine path:
   * `txnmine` (node builds the TxPoW header with the real block number /
   * difficulty / magic and mines) followed by `sendtransaction`. When absent,
   * callers fall back to SDK-side mining + `broadcastTxPoW`.
   */
  submitTransaction?(
    txBytes: Uint8Array,
    witnessBytes: Uint8Array,
    id?: string,
  ): Promise<BroadcastResult>;
}
