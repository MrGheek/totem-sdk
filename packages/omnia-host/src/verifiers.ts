/**
 * Chain-backed verifiers the host supplies to its own security controls.
 *
 * Two host controls are only real if something supplies their verifier:
 * `HostApiContext.allocationRecoveryVerifier` (OMN-114) gates whether released
 * pool capital is actually back on chain, and
 * `HostApiContext.vtxoClaimVerifier` (OMN-007) decides whether a VTXO claim is
 * backed by a signature over the canonical claim preimage.
 *
 * Neither can be a caller assertion, so the default host construction supplies
 * the implementations below, built from the chain provider it already owns. An
 * embedder may override either one through `OmniaHostDependencies`; the point of
 * these defaults is that the security branch is never left un-supplied.
 */

import { bytesToHex, coinAmountAtoms, hexToBytes, sha3_256 } from '@totemsdk/core';
import { verifyChannelSignature } from '@totemsdk/omnia';
import {
  confirmationDepth,
  type ChainStateProvider,
  type ChainTip,
  type ChainTransaction,
} from '@totemsdk/chain-provider';
import type { LiquidityPosition } from '@totemsdk/liquidity-bond';
import type { VtxoClaimSignatureVerifier } from '@totemsdk/vtxo';

function normalizeHex(value: string | undefined): string {
  return (value ?? '').replace(/^0x/i, '').toLowerCase();
}

function isHexKey(value: string): boolean {
  return /^[0-9a-f]{64}$/i.test(normalizeHex(value));
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

// ─── allocation recovery ──────────────────────────────────────────────────────

/** One recovery claim handed to `HostApiContext.allocationRecoveryVerifier`. */
export interface AllocationRecoveryClaim {
  positionId: string;
  allocationId: string;
  amount: bigint;
  /** Chain reference for the transaction that returned the capital. */
  evidenceRef: string;
  recoveredAmount: bigint;
}

export interface AllocationRecoveryVerdict {
  valid: boolean;
  reason?: string;
}

export interface ChainAllocationRecoveryVerifierOptions {
  /** Chain truth for the evidence transaction. Without it, recovery fails closed. */
  chainProvider?: Pick<
    ChainStateProvider,
    'getTip' | 'getTransaction'
  >;
  /** Authoritative registry record for the position being released. */
  positionOf: (positionId: string) => LiquidityPosition | undefined;
  /** Confirmations required before a recovery transaction counts (default 1). */
  minConfirmations?: number;
}

/**
 * OMN-114 / R2-POOL: verify that the payout which claims to return an
 * allocation's capital is a real, included chain transaction that pays the
 * position's own address at least the claimed amount.
 *
 * The caller-supplied `recoveredAmount` is only a claim. Availability is
 * restored only when the chain says the position was paid, so this reads the
 * transaction body (never "a coin sits at the address") and binds it to
 * `position.lpAddress` and the position's funding token.
 */
export function createChainAllocationRecoveryVerifier(
  options: ChainAllocationRecoveryVerifierOptions,
): (claim: AllocationRecoveryClaim) => Promise<AllocationRecoveryVerdict> {
  const required = options.minConfirmations ?? 1;
  return async (claim) => {
    const { chainProvider } = options;
    if (!chainProvider?.getTransaction || !chainProvider.getTip) {
      return {
        valid: false,
        reason: 'allocation recovery requires a chain provider that can read transactions',
      };
    }
    const position = options.positionOf(claim.positionId);
    if (!position) {
      return { valid: false, reason: `position ${claim.positionId} is not in the pool registry` };
    }
    if (!position.lpAddress) {
      return { valid: false, reason: `position ${claim.positionId} has no owner address to verify against` };
    }
    if (claim.recoveredAmount < claim.amount) {
      return {
        valid: false,
        reason: `recovered ${claim.recoveredAmount} is less than the allocated ${claim.amount}`,
      };
    }
    const evidenceRef = normalizeHex(claim.evidenceRef);
    if (evidenceRef.length === 0) {
      return { valid: false, reason: 'allocation recovery evidence is empty' };
    }
    let transaction: ChainTransaction | null;
    let tip: ChainTip;
    try {
      transaction = await chainProvider.getTransaction(evidenceRef);
      tip = await chainProvider.getTip();
    } catch (error) {
      return {
        valid: false,
        reason: `allocation recovery evidence could not be read: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (!transaction) {
      return { valid: false, reason: `recovery evidence ${claim.evidenceRef} is not a known transaction` };
    }
    if (typeof transaction.block !== 'number') {
      return { valid: false, reason: `recovery evidence ${claim.evidenceRef} is not included in a block` };
    }
    const depth = confirmationDepth(transaction.block, tip.block);
    if (depth === null || depth < required) {
      return {
        valid: false,
        reason: `recovery evidence ${claim.evidenceRef} has depth ${depth ?? 0}, requires ${required}`,
      };
    }

    const owner = normalizeHex(position.lpAddress);
    const tokenId = normalizeHex(position.funding?.tokenId ?? '0x00');
    let paid = 0n;
    for (const output of transaction.outputs ?? []) {
      if (normalizeHex(output.address) !== owner) continue;
      // A native-token output carries no token id; every other token must match
      // the asset the position was funded in.
      if (normalizeHex(output.tokenId ?? '0x00') !== tokenId) continue;
      try {
        paid += coinAmountAtoms({ amount: output.amount });
      } catch {
        return {
          valid: false,
          reason: `recovery evidence ${claim.evidenceRef} has an unreadable output amount`,
        };
      }
    }
    if (paid < claim.recoveredAmount) {
      return {
        valid: false,
        reason: `recovery evidence pays ${paid} to ${position.lpAddress}, less than the claimed ${claim.recoveredAmount}`,
      };
    }
    return { valid: true };
  };
}

// ─── VTXO claim signatures ────────────────────────────────────────────────────

export interface ChainVtxoClaimVerifierOptions {
  /**
   * Resolves an address-shaped claim signer to its on-chain key. Key-shaped
   * signers (the host's `publicKeyDigest` form) need no lookup.
   */
  chainProvider?: Pick<ChainStateProvider, 'getAddressInfo'>;
}

/**
 * OMN-007: verify a VTXO claim signature over the canonical claim preimage.
 *
 * The signer is never taken on trust:
 *   - a 32-byte signer identity is the WOTS tree-root public key itself, so the
 *     signature must verify against that key (`verifyChannelSignature`), and
 *   - an address-shaped signer is resolved through the chain provider's
 *     `addressinfo`, so the key that verifies is the one the chain reports for
 *     that address.
 *
 * A caller-supplied `publicKey` may repeat the key but can never substitute for
 * it. `@totemsdk/vtxo`'s `verifyVtxoClaim` uses this to decide which claimed
 * signer identities are actually backed by a signature.
 */
export function createChainVtxoClaimVerifier(
  options: ChainVtxoClaimVerifierOptions = {},
): VtxoClaimSignatureVerifier {
  return async ({ signer, preimage, signature, publicKey }) => {
    if (!signer || !(preimage instanceof Uint8Array) || preimage.length === 0) return false;
    if (!(signature instanceof Uint8Array) || signature.length === 0) return false;

    let key: Uint8Array | undefined;
    if (isHexKey(signer)) {
      // The host's participant identity is the WOTS tree-root public key.
      key = hexToBytes(signer);
    } else if (options.chainProvider?.getAddressInfo) {
      try {
        const info = await options.chainProvider.getAddressInfo(signer);
        if (info?.publickey && isHexKey(info.publickey)) key = hexToBytes(info.publickey);
      } catch {
        return false;
      }
    }
    if (!key || key.length !== 32) return false;
    // A supplied key is only a hint: it must be the key the signer identity
    // already names.
    if (publicKey && !sameBytes(publicKey, key)) return false;

    try {
      // The claim preimage is variable-length text; WOTS signs a 32-byte digest,
      // so both sides use the repository's canonical SHA3-256.
      return verifyChannelSignature(signature, sha3_256(preimage), `0x${bytesToHex(key)}`);
    } catch {
      return false;
    }
  };
}
