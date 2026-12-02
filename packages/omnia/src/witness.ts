import { concat, writeMiniNumber } from '@totemsdk/core';
import type { SignedChannelState } from './types.js';
import { assertBroadcastProofs as assertTxBroadcastProofs, serializeDraftWitness } from '@totemsdk/tx-builder';

export interface OmniaWitnessProofs {
  /** Serialized Minima CoinProof bytes, one per spending input. */
  coinProofs: Uint8Array[];
  /** Serialized Minima ScriptProof bytes required by the input scripts. */
  scriptProofs: Uint8Array[];
}

export interface OmniaWitnessOptions extends OmniaWitnessProofs {
  /** Serialized Minima Signature objects. Must match the transaction digest being broadcast. */
  signatures: Uint8Array[];
}

function serializeProofList(items: Uint8Array[]): Uint8Array[] {
  return [writeMiniNumber(BigInt(items.length), 0), ...items];
}

export function serializeOmniaWitness(options: OmniaWitnessOptions): Uint8Array {
  return serializeDraftWitness(options);
}

export function assertBroadcastProofs(proofs?: Partial<OmniaWitnessProofs>): asserts proofs is OmniaWitnessProofs {
  assertTxBroadcastProofs(proofs);
}

/**
 * Close-package signatures in `MULTISIG` key order.
 *
 * Minima verifies `MULTISIG(n pkA pkB …)` against the witness in key order, so
 * the witness must follow the channel's party order, never object insertion
 * order. R2-WIT-7: the old default was `Object.values(artifact.signatures)`,
 * i.e. exactly the insertion order this doc forbids — a package assembled in a
 * different order produced a witness the covenant verifies against the wrong
 * key. The caller must supply the channel's party order; there is no safe
 * default, and a party with no signature is an error rather than silently
 * dropped from the witness.
 */
export function closePackageSignatureBytes(
  state: SignedChannelState,
  tx: 'update' | 'settlement',
  partyOrder: string[],
): Uint8Array[] {
  const closePackage = state.closePackage;
  if (!closePackage) throw new Error('Missing close package for witness assembly');
  if (!Array.isArray(partyOrder) || partyOrder.length === 0) {
    throw new Error(
      'closePackageSignatureBytes requires the channel party order: '
      + 'MULTISIG verifies signatures in key order, not insertion order',
    );
  }
  const artifact = closePackage[tx];
  return partyOrder.map((partyId) => {
    const signature = artifact.signatures[partyId];
    if (!(signature instanceof Uint8Array)) {
      throw new Error(`Close package has no ${tx} signature for party ${partyId}`);
    }
    return signature;
  });
}
