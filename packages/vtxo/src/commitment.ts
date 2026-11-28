import { sha3_256, toHex, hexToBytes, canonicalJsonStrict } from '@totemsdk/core';
import { OmniaVtxo, VtxoId, VtxoProof } from './types.js';
import { EMPTY_LEAF } from './constants.js';

/** Domain-separated hash prefixes (#33) — a hash on one record cannot replay against another. */
// Protocol domain separators are intentionally stable across the package rename.
// Changing them would change every VTXO id, leaf, receipt and epoch.
export const VTXO_ID_DOMAIN = 'totemsdk/vtxo/id/v1';
export const VTXO_POOL_ID_DOMAIN = 'totemsdk/vtxo/pool/v1';
export const VTXO_LEAF_DOMAIN = 'totemsdk/vtxo/leaf/v1';
export const VTXO_RECEIPT_DOMAIN = 'totemsdk/vtxo/receipt/v1';
export const VTXO_RECEIPT_BINDING_DOMAIN = 'totemsdk/vtxo/receipt-binding/v1';
export const VTXO_BATCH_DOMAIN = 'totemsdk/vtxo/batch/v1';
export const VTXO_EPOCH_DOMAIN = 'totemsdk/vtxo/epoch/v1';

/**
 * Canonical batch commitment (RFC-038 §3.2): the operator signs this over the
 * pool, epoch, Merkle root, and the ordered VTXO ids in the batch.
 */
export function computeBatchCommitment(
  poolId: string,
  epoch: number,
  root: string,
  orderedIds: readonly string[],
): string {
  return toHex(sha3_256(new TextEncoder().encode(
    VTXO_BATCH_DOMAIN + canonicalJsonStrict({ poolId, epoch, root, orderedIds: [...orderedIds] }),
  )));
}


/** Receipt commitment binds every semantically relevant receipt field. */
export function computeVtxoReceiptCommitment(
  receipt: {
    receiptId: string;
    poolId: string;
    op: string;
    inputIds: readonly string[];
    outputIds: readonly string[];
    epoch: number;
    at: number;
  },
  root: string,
): string {
  return toHex(sha3_256(new TextEncoder().encode(
    VTXO_RECEIPT_BINDING_DOMAIN + canonicalJsonStrict({
      poolId: receipt.poolId,
      epoch: receipt.epoch,
      root,
      receiptId: receipt.receiptId,
      op: receipt.op,
      inputIds: [...receipt.inputIds],
      outputIds: [...receipt.outputIds],
      at: receipt.at,
    }),
  )));
}

export function computeVtxoReceiptCommitmentBytes(
  receipt: Parameters<typeof computeVtxoReceiptCommitment>[0],
  root: string,
): Uint8Array {
  return hexToBytes(computeVtxoReceiptCommitment(receipt, root));
}

/** The 32-byte digest of a batch commitment, for signing. */
export function computeBatchCommitmentBytes(
  poolId: string,
  epoch: number,
  root: string,
  orderedIds: readonly string[],
): Uint8Array {
  return hexToBytes(computeBatchCommitment(poolId, epoch, root, orderedIds));
}

function sha3hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  return toHex(sha3_256(bytes));
}

function hashPair(a: string, b: string): string {
  const [left, right] = a <= b ? [a, b] : [b, a];
  const combined = left + right;
  const bytes = hexToBytes(combined);
  return toHex(sha3_256(bytes));
}

export function computeVtxoLeaf(vtxo: OmniaVtxo): string {
  const input = [
    VTXO_LEAF_DOMAIN,
    vtxo.vtxoId,
    vtxo.owner,
    vtxo.amount.toString(),
    vtxo.tokenId,
    vtxo.epoch.toString(),
    vtxo.poolId,
  ].join(':');
  return sha3hex(input);
}

export interface ComputeVtxoIdParams {
  poolId: string;
  owner: string;
  amount: bigint;
  tokenId: string;
  nonce: string;
  /**
   * OMN-046: replacement outputs include the epoch so a refresh can never
   * reproduce its own input id (which would overwrite the consumed record).
   */
  epoch?: number;
}

/**
 * OMN-117: every VTXO transformation that produces a batch of outputs must
 * assert their identifiers are unique. Identical amounts with identical nonces
 * derive identical ids, and the proof map is keyed by id, so collisions
 * overwrite or confuse output records. Shared by split and merge.
 */
export function assertUniqueOutputIds(
  ids: readonly string[],
  makeError: (message: string) => Error,
): void {
  if (new Set(ids).size !== ids.length) {
    throw makeError('Duplicate VTXO IDs detected in output batch — every output needs a unique nonce');
  }
}

export function computeVtxoId(params: ComputeVtxoIdParams): string {
  const input = [
    VTXO_ID_DOMAIN,
    params.poolId,
    params.owner,
    params.amount.toString(),
    params.tokenId,
    params.nonce,
    // Only replacement outputs carry an epoch; mint ids stay stable.
    ...(params.epoch !== undefined ? [params.epoch.toString()] : []),
  ].join(':');
  return sha3hex(input);
}

export interface ComputePoolIdParams {
  operator: string;
  tokenId: string;
  nonce: string;
}

export function computePoolId(params: ComputePoolIdParams): string {
  const input = [
    VTXO_POOL_ID_DOMAIN,
    params.operator,
    params.tokenId,
    params.nonce,
  ].join(':');
  return sha3hex(input);
}

function nextPowerOfTwo(n: number): number {
  if (n <= 1) return 1;
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

export function computeCommitmentRoot(leaves: string[]): string {
  if (leaves.length === 0) return EMPTY_LEAF;

  const size = nextPowerOfTwo(leaves.length);
  const level: string[] = new Array(size).fill(EMPTY_LEAF);
  for (let i = 0; i < leaves.length; i++) {
    level[i] = leaves[i];
  }

  let current = level;
  while (current.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < current.length; i += 2) {
      next.push(hashPair(current[i], current[i + 1]));
    }
    current = next;
  }

  return current[0];
}

export interface MerkleProofNode {
  sibling: string;
  position: 'left' | 'right';
}

export function verifyMerkleProof(
  leaf: string,
  proof: MerkleProofNode[],
  root: string,
): boolean {
  let current = leaf;
  for (const node of proof) {
    if (node.position === 'left') {
      current = hashPair(node.sibling, current);
    } else {
      current = hashPair(current, node.sibling);
    }
  }
  return current === root;
}

export interface VtxoProofSet {
  root: string;
  proofs: Record<VtxoId, VtxoProof>;
}

/** A leaf committed by a pool membership set. */
export interface VtxoCommitmentMember {
  vtxoId: VtxoId;
  leaf: string;
  epoch: number;
}

/** Derive the commitment member record for a VTXO without changing its leaf. */
export function vtxoCommitmentMember(vtxo: OmniaVtxo): VtxoCommitmentMember {
  return { vtxoId: vtxo.vtxoId, leaf: computeVtxoLeaf(vtxo), epoch: vtxo.epoch };
}

/**
 * Build one proof set over an existing membership set.
 *
 * Sorting is by `vtxoId`, so appending a member never changes the position of
 * an existing member relative to the others and the leaf of an existing VTXO
 * is never recomputed (OMN-002).
 */
export function buildVtxoProofSetFromMembers(
  members: readonly VtxoCommitmentMember[],
): VtxoProofSet {
  if (members.length === 0) {
    return { root: EMPTY_LEAF, proofs: {} };
  }

  const sorted = [...members].sort((a, b) =>
    a.vtxoId < b.vtxoId ? -1 : a.vtxoId > b.vtxoId ? 1 : 0
  );
  const leaves: string[] = sorted.map(m => m.leaf);

  const size = nextPowerOfTwo(leaves.length);
  const paddedLeaves: string[] = [...leaves];
  while (paddedLeaves.length < size) paddedLeaves.push(EMPTY_LEAF);

  const levels: string[][] = [paddedLeaves];
  let current = paddedLeaves;
  while (current.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < current.length; i += 2) {
      next.push(hashPair(current[i], current[i + 1]));
    }
    levels.push(next);
    current = next;
  }

  const root = current[0];
  const proofs: Record<VtxoId, VtxoProof> = {};

  sorted.forEach((member, idx) => {
    const siblings: string[] = [];
    const positions: Array<'left' | 'right'> = [];
    let pos = idx;

    for (let lvl = 0; lvl < levels.length - 1; lvl++) {
      const isLeft = pos % 2 === 0;
      const siblingIdx = isLeft ? pos + 1 : pos - 1;
      const sibling = levels[lvl][siblingIdx] ?? EMPTY_LEAF;
      siblings.push(sibling);
      positions.push(isLeft ? 'right' : 'left');
      pos = Math.floor(pos / 2);
    }

    proofs[member.vtxoId] = {
      leaf: member.leaf,
      root,
      siblings,
      positions,
      epoch: member.epoch,
      batchId: root,
    };
  });

  return { root, proofs };
}

export function buildVtxoProofSet(vtxos: OmniaVtxo[]): VtxoProofSet {
  return buildVtxoProofSetFromMembers(vtxos.map(vtxoCommitmentMember));
}

export function computeReceiptId(
  poolId: string,
  op: string,
  inputIds: string[],
  outputIds: string[],
  at: number,
): string {
  const input = [
    VTXO_RECEIPT_DOMAIN,
    poolId,
    op,
    inputIds.sort().join(','),
    outputIds.sort().join(','),
    at.toString(),
  ].join(':');
  return sha3hex(input);
}


/** Operator-signed epoch record commitment (spend-state authority). */
export function computeEpochCommitmentBytes(
  poolId: string,
  epoch: number,
  root: string,
  receiptIds: readonly string[],
  inputIds: readonly string[],
): Uint8Array {
  return hexToBytes(sha3hex([
    VTXO_EPOCH_DOMAIN,
    poolId,
    epoch.toString(),
    root,
    [...receiptIds].sort().join(','),
    [...inputIds].sort().join(','),
  ].join('|')));
}
