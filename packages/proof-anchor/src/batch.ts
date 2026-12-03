/**
 * Merkle batch anchoring.
 *
 * One chain anchor commits a root over N proofs. Each proof retains an
 * inclusion path back to the root. Only the root is submitted on-chain.
 */

import { hashCanonicalStrict } from '@totemsdk/core';
import { createAnchorCommitment, verifyProof, type SignedProof } from '@totemsdk/proof';
import { createAnchorIntent } from './intent.js';
import {
  PROOF_ANCHOR_PORT,
  type AnchorBatch,
  type AnchorBatchLeaf,
  type AnchorBatchProof,
  type AnchorBatchProofStep,
  type AnchorCreateOptions,
} from './types.js';

export const DEFAULT_MAX_BATCH_SIZE = 256;
export const DEFAULT_MAX_BATCH_BYTES = 256 * 1024;

function node(left: string, right: string): string {
  return hashCanonicalStrict('totem.proof-anchor.batch.node.v1', { left, right });
}

function leafBytes(leaves: AnchorBatchLeaf[]): number {
  return new TextEncoder().encode(JSON.stringify(leaves)).byteLength;
}

function leafDigest(proofId: string, commitment: string): string {
  return hashCanonicalStrict('totem.proof-anchor.batch.leaf.v1', { proofId, commitment });
}

function pathFor(layers: string[][], index: number): AnchorBatchProofStep[] {
  const siblings: AnchorBatchProofStep[] = [];
  let cursor = index;
  for (let layer = 0; layer < layers.length - 1; layer += 1) {
    const nodes = layers[layer]!;
    const isRight = cursor % 2 === 1;
    const siblingIndex = isRight ? cursor - 1 : cursor + 1;
    siblings.push({
      hash: nodes[siblingIndex] ?? nodes[cursor]!,
      position: isRight ? 'left' : 'right',
    });
    cursor = Math.floor(cursor / 2);
  }
  return siblings;
}

export function verifyAnchorBatchInclusion(
  batch: AnchorBatch,
  proofId: string,
  commitment?: string,
): boolean {
  const leaf = batch.leaves.find((entry) => entry.proofId === proofId);
  if (!leaf) return false;
  if (commitment !== undefined && leaf.commitment !== commitment) return false;
  const expected = leafDigest(leaf.proofId, leaf.commitment);
  if (leaf.digest !== expected) return false;
  const proof = batch.proofs.find((entry) => entry.proofId === proofId);
  if (!proof || proof.leaf.digest !== leaf.digest) return false;
  let hash = leaf.digest;
  for (const step of proof.siblings) {
    hash = step.position === 'left' ? node(step.hash, hash) : node(hash, step.hash);
  }
  return hash === batch.root;
}

export function createAnchorBatch(
  proofs: SignedProof[],
  provider: string,
  options: AnchorCreateOptions = {},
): AnchorBatch {
  if (proofs.length === 0) throw new Error('proof-anchor batch must contain at least one proof');
  const maxBatchSize = options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE;
  const maxBatchBytes = options.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES;
  if (!Number.isSafeInteger(maxBatchSize) || maxBatchSize <= 0) {
    throw new Error(`proof-anchor batch: maxBatchSize must be a positive integer, got ${maxBatchSize}`);
  }
  if (!Number.isSafeInteger(maxBatchBytes) || maxBatchBytes <= 0) {
    throw new Error(`proof-anchor batch: maxBatchBytes must be a positive integer, got ${maxBatchBytes}`);
  }
  if (proofs.length > maxBatchSize) {
    throw new Error(`proof-anchor batch: ${proofs.length} proofs exceeds maxBatchSize ${maxBatchSize}`);
  }
  const chainId = options.chainId ?? 'minima';
  const port = options.port ?? PROOF_ANCHOR_PORT;
  const seen = new Set<string>();
  const leaves: AnchorBatchLeaf[] = [];
  for (const proof of proofs) {
    const checked = verifyProof(proof);
    if (!checked.valid) throw new Error(`proof-anchor batch: invalid proof ${proof.proofId}`);
    if (seen.has(proof.proofId)) throw new Error(`proof-anchor batch: duplicate proof ${proof.proofId}`);
    seen.add(proof.proofId);
    const commitment = createAnchorCommitment(proof);
    const intent = createAnchorIntent(proof, provider, { chainId, port, ...options });
    leaves.push({
      anchorId: intent.anchorId,
      proofId: proof.proofId,
      commitment,
      digest: leafDigest(proof.proofId, commitment),
    });
  }
  leaves.sort((a, b) => a.proofId.localeCompare(b.proofId));
  const bytes = leafBytes(leaves);
  if (bytes > maxBatchBytes) {
    throw new Error(`proof-anchor batch: ${bytes} bytes exceeds maxBatchBytes ${maxBatchBytes}`);
  }

  const layers: string[][] = [leaves.map((leaf) => leaf.digest)];
  while (layers[layers.length - 1]!.length > 1) {
    const current = layers[layers.length - 1]!;
    const next: string[] = [];
    for (let index = 0; index < current.length; index += 2) {
      const left = current[index]!;
      const right = current[index + 1] ?? left;
      next.push(node(left, right));
    }
    layers.push(next);
  }
  const root = layers[layers.length - 1]![0]!;
  const batchId = hashCanonicalStrict('totem.proof-anchor.batch.v1', {
    provider,
    chainId,
    port,
    root,
  });
  const batchLeaves: AnchorBatchLeaf[] = leaves.map((leaf) => ({ ...leaf }));
  const proofsOut: AnchorBatchProof[] = batchLeaves.map((leaf, index) => ({
    proofId: leaf.proofId,
    leaf,
    siblings: pathFor(layers, index),
    valid: true,
  }));
  return { batchId, root, leaves: batchLeaves, proofs: proofsOut, provider, chainId, port, createdAt: Date.now(), bytes };
}


export function createAnchorBatchIntent(
  batch: AnchorBatch,
  options: AnchorCreateOptions = {},
): import('./types.js').AnchorIntent {
  const scope = options.scope ?? 'default';
  const body = {
    batchId: batch.batchId,
    provider: batch.provider,
    chainId: batch.chainId,
    port: batch.port,
    scope,
  };
  return {
    anchorId: hashCanonicalStrict('totem.proof-anchor.batch-anchor.v1', body),
    proofId: `batch:${batch.batchId}`,
    commitment: batch.root,
    provider: batch.provider,
    chainId: batch.chainId,
    port: batch.port,
    idempotencyKey: hashCanonicalStrict('totem.proof-anchor.batch-intent.v1', body),
    batch,
    createdAt: batch.createdAt,
  };
}
