import type { OmniaChannel } from '@totemsdk/omnia';
import type { ChannelSigner } from '@totemsdk/omnia';
import type { SigningIndices } from '@totemsdk/wots-lease';

// Re-export OmniaChannel for convenience so callers import only from this package.
export type { OmniaChannel };

export type FactoryStatus = 'opening' | 'active' | 'closing' | 'closed';

// ─── Participants ─────────────────────────────────────────────────────────────

export interface FactoryParticipant {
  partyId: string;
  publicKeyDigest: string;
  addressIndex: number;
  /** Amount this participant contributes to the factory. */
  contributionAmount: bigint;
  /**
   * UTXO coin ID this participant contributes to the factory funding TX.
   * When ALL participants supply a fundingCoinId and a chainProvider is given
   * to `createFactory`, the N-input → 1-output funding TX is built, mined,
   * and broadcast on-chain.  Omit for in-memory / test-only factories.
   */
  fundingCoinId?: string;
  /** Address to receive funds on cooperative settlement. Falls back to publicKeyDigest. */
  settlementAddress?: string;
  /** Native transport identity (ed25519 pubkey) from the signed manifest. */
  transportPubkey?: string;
}

// ─── Lease bundle ─────────────────────────────────────────────────────────────

/**
 * Minimal lease operations required by the factory signing cycle.
 *
 * This is a structural subset of `WotsLeaseProvider` from `@totemsdk/wots-lease`.
 * Any real `WotsLeaseProvider` satisfies this interface.  In tests, only these
 * three methods need to be mocked — no other watermark or sync methods required.
 */
export interface FactoryLeaseOps {
  reserveKeyUse(params: {
    treeId: string;
    purpose?: string;
    payloadHash?: string;
    ttlMs?: number;
  }): Promise<{ reservationId: string; indices: SigningIndices; expiresAt: number }>;
  commitKeyUse(reservationId: string, txId: string): Promise<void>;
  burnReservation(reservationId: string, reason: string): Promise<void>;
}

/**
 * Bundle of `FactoryLeaseOps` + `ChannelSigner` for one factory participant.
 *
 * In production, wire a real `WotsLeaseProvider` (which satisfies `FactoryLeaseOps`
 * structurally) and a `ChannelSigner` backed by the participant's WOTS tree key.
 * In tests, provide mock implementations of all three methods on `leaseProvider`.
 *
 * The optional `verify` callback overrides the default `wotsVerifyDigest` from
 * `@totemsdk/core`, allowing test code to inject a no-op verifier without
 * requiring real WOTS key material.
 */
/**
 * On-chain funding material for one factory participant. Required by
 * `createFactory` when the on-chain funding path is used (every participant
 * supplies a `fundingCoinId` and a `chainProvider` is given).
 */
export interface FactoryFundingMaterial {
  partyId: string;
  /** Serialized Minima CoinProof for this party's funding coin (coinexport `data`). */
  coinProof: Uint8Array;
  /** Address of the funding coin (must match the coin in `coinProof`). */
  coinAddress?: string;
  /** Funding coin script; used to build its ScriptProof when `scriptProof` is absent. */
  script?: string;
  /** Pre-built serialized ScriptProof for the funding coin's address. */
  scriptProof?: Uint8Array;
  /** Sign the funding TX digest with the funding coin's wallet key. */
  signer?: (digest: Uint8Array) => Promise<Uint8Array> | Uint8Array;
  /** Or a pre-computed serialized Signature over the funding digest. */
  signature?: Uint8Array;
}

export interface WotsLeaseBundle {
  leaseProvider: FactoryLeaseOps;
  signer: ChannelSigner;
  /**
   * Optional verify override. When absent, the implementation falls back to
   * `wotsVerifyDigest(sig, commitment, fromHex(pkd))` from `@totemsdk/core`.
   *
   * Signature: `(sig, commitment, pkd_hex) => boolean`
   */
  verify?: (sig: Uint8Array, commitment: Uint8Array, pkdHex: string) => boolean;
}

// ─── Factory state ────────────────────────────────────────────────────────────

export type FactorySignature = Uint8Array;

export interface FactoryLogEntry {
  sequence: number;
  timestamp: number;
  event: 'create' | 'accept' | 'reallocate' | 'virtual_open' | 'virtual_close' | 'dispute';
  allocations: Record<string, bigint>;
  virtualChannelIds: string[];
}

/**
 * OMN-095: the two production capability levels of a factory.
 *
 * `checkpoint` is the only mode that can back a unilateral exit. `none` is a
 * release restriction, not an equivalent alternative.
 */
export type FactoryAllocationEnforcement = 'checkpoint' | 'none';

export interface ChannelFactory {
  factoryId: string;
  participants: FactoryParticipant[];
  totalValue: bigint;
  tokenId: string;
  /**
   * Token scale exponent, matching Minima's `Token.mTokenScale`:
   * `tokenAmount = minimaRawAmount × 10^scale`. Native Minima (tokenId `0x00`)
   * has scale 0. Coloured coins use `MINIMA_MAX_DECIMAL_PLACES − scale`
   * (44 − scale) decimal places. All factory amounts are held in scaled token
   * units; TX builders convert to raw Minima via `toRawMinima()`.
   */
  tokenScale: number;

  /** Current committed allocations: sum must equal `totalValue − sum(vc.totalValue)`. */
  allocations: Record<string, bigint>;
  /** Currently open virtual channels backed by this factory's shared UTXO. */
  virtualChannels: OmniaChannel[];

  /**
   * OMN-058: the covenant only permits cooperative spends that recreate the
   * coin at the same script/value with the checkpoint sequence advanced
   * (`enforceCheckpoints`). When set, off-chain allocation changes (virtual
   * channels) are refused until they can be committed as a checkpoint, so a
   * unilateral escape can never pay a stale split.
   */
  enforceCheckpoints?: boolean;

  /**
   * OMN-095: what a participant's latest allocation is enforceable to.
   *
   * - `checkpoint` — the covenant only accepts a same-script, same-value
   *   successor whose sequence advanced by one, so a unilateral exit pays the
   *   latest **confirmed** allocation.
   * - `none` — the legacy off-chain mode. The timeout escape pays the original
   *   funding split, so a newer off-chain allocation is *not* unilaterally
   *   enforceable. Creating this mode requires an explicit opt-in.
   */
  allocationEnforcement?: FactoryAllocationEnforcement;

  /** Monotonically increasing. Incremented on every committed state transition. */
  currentSequence: number;
  status: FactoryStatus;
  stateLog: FactoryLogEntry[];

  /** N-of-N MULTISIG KISSVM script for the factory's on-chain UTXO. */
  fundingScript: string;
  /** Script address (SHA3-256 of normalised script). */
  fundingAddress: string;
  /** TxPoW ID of the factory funding TX (hex) — set after createFactory mines the TX. */
  fundingTxId?: string;
  /** CoinID of the factory's shared UTXO — required for settlement and dispute. */
  fundingCoinId?: string;

  /**
   * Absolute block at which any single party may unilaterally escape
   * (`STATE(103)` on the funding coin).
   *
   * The covenant asserts `SAMESTATE(103 103)` on every cooperative spend, so a
   * settlement transaction must carry this exact value. It is recorded at
   * opening because it is derived from the chain tip at funding time and cannot
   * be recomputed later. Absent on factories funded before this field existed;
   * their cooperative close cannot satisfy the covenant (it never could).
   */
  escapeBlock?: number;

  /**
   * Hex-encoded commitment (TX draft digest or state hash) that all participants
   * must sign during the current opening or signing round.
   * Set by `createFactory`; cleared when the factory becomes 'active'.
   */
  pendingCommitment?: string;
  /**
   * Partial signatures collected so far for the pending commitment.
   * Keyed by `partyId`.  Cleared when all N parties have signed.
   */
  pendingSignatures: Record<string, FactorySignature>;
}

// ─── Settlement & dispute payloads ───────────────────────────────────────────

export interface FactorySettlementPayload {
  factoryId: string;
  sequence: number;
  /** Serialized settlement OmniaTxDraft (hex) — built by `serializeTxDraft` from @totemsdk/omnia. */
  settlementTxHex: string;
  finalAllocations: Record<string, bigint>;
  /** SHA3-256 TxPoW ID (hex) — populated when closeFactory is given a chainProvider. */
  txpowId?: string;
}

export interface FactoryDisputePayload {
  factoryId: string;
  latestSequence: number;
  fundingTxId: string;
  allocations: Record<string, bigint>;
  virtualChannelIds: string[];
  stateLog: FactoryLogEntry[];
  evidence: string;
}
