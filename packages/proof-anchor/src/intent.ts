import { hashCanonicalStrict } from '@totemsdk/core';
import { createAnchorCommitment, type SignedProof } from '@totemsdk/proof';
import {
  PROOF_ANCHOR_PORT,
  type AnchorCreateOptions,
  type AnchorIntent,
} from './types.js';

export function createAnchorIntent(
  proof: SignedProof,
  provider: string,
  options: AnchorCreateOptions = {},
): AnchorIntent {
  const chainId = options.chainId ?? 'minima';
  const port = options.port ?? PROOF_ANCHOR_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 255) {
    throw new Error(`proof-anchor port must be 0..255, got ${options.port}`);
  }
  const commitment = createAnchorCommitment(proof);
  const body = {
    proofId: proof.proofId,
    commitment,
    provider,
    chainId,
    port,
    scope: options.scope ?? 'default',
  };
  return {
    anchorId: hashCanonicalStrict('totem.proof-anchor.anchor.v1', body),
    proofId: proof.proofId,
    commitment,
    provider,
    chainId,
    port,
    ...(options.address ? { address: options.address } : {}),
    ...(options.amount ? { amount: options.amount } : {}),
    idempotencyKey: hashCanonicalStrict('totem.proof-anchor.intent.v1', body),
    createdAt: Date.now(),
    expiresAt: proof.expiresAt,
  };
}
