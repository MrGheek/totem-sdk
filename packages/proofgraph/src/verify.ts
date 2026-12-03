/**
 * Graph-level verification.
 *
 * verifyProofGraph: iterates proof nodes, recovers SignedProof from node.data,
 * and delegates to @totemsdk/proof's verifyProof for each one.
 * Never reimplements cryptography.
 *
 * verifyGraphProofs: same logic, returns the list of invalid proof IDs (string[]).
 */

import * as proofModule from '@totemsdk/proof';
import type { SignedProof } from '@totemsdk/proof';
import type {
  AnchorVerificationInput,
  AnchorVerifier,
  ProofGraph,
  ProofGraphAnchorVerifyResult,
  ProofGraphVerifyResult,
} from './types.js';

/**
 * Verify every proof node stored in the graph.
 *
 * Iterates nodes of type 'proof', casts node.data back to SignedProof,
 * and calls proofModule.verifyProof() from @totemsdk/proof.
 * Returns { valid: true } if ALL proofs pass; otherwise lists the failing proofIds.
 */
export function verifyProofGraph(
  graph: ProofGraph,
  _options?: Record<string, unknown>,
): ProofGraphVerifyResult {
  const invalidProofs: string[] = [];

  for (const node of graph.nodes) {
    if (node.type !== 'proof' || !node.data) continue;

    const signedProof = node.data as unknown as SignedProof;
    const result = proofModule.verifyProof(signedProof);
    if (!result.valid) {
      invalidProofs.push(node.refId);
    }
  }

  return {
    valid: invalidProofs.length === 0,
    invalidProofs,
  };
}

/**
 * Returns the list of invalid proof IDs in the graph.
 * Equivalent to verifyProofGraph(graph).invalidProofs.
 */
export function verifyGraphProofs(graph: ProofGraph): string[] {
  return verifyProofGraph(graph).invalidProofs;
}

/**
 * Verify anchor nodes through an injected chain/provider verifier.
 *
 * proofgraph never calls a chain itself. Without this verifier, an anchor is
 * only structural metadata and must not be reported as chain-confirmed.
 */
export async function verifyProofGraphAnchors(
  graph: ProofGraph,
  verifier: AnchorVerifier,
  options: { requireTxId?: boolean } = {},
): Promise<ProofGraphAnchorVerifyResult> {
  const invalidAnchors: string[] = [];
  let checked = 0;
  let skipped = 0;
  for (const node of graph.nodes) {
    if (node.type !== 'anchor') continue;
    const data = { hash: node.refId, ...(node.data ?? {}) } as AnchorVerificationInput;
    if (options.requireTxId !== false && !data.txId) {
      skipped += 1;
      continue;
    }
    checked += 1;
    try {
      const result = await verifier.verify(data);
      if (!result.valid) invalidAnchors.push(node.refId);
    } catch {
      invalidAnchors.push(node.refId);
    }
  }
  return { checked, valid: invalidAnchors.length === 0, invalidAnchors, skipped };
}

export async function verifyProofGraphWithAnchors(
  graph: ProofGraph,
  verifier: AnchorVerifier,
  options?: { requireTxId?: boolean },
): Promise<ProofGraphVerifyResult> {
  const proofs = verifyProofGraph(graph);
  const anchors = await verifyProofGraphAnchors(graph, verifier, options);
  return {
    ...proofs,
    valid: proofs.valid && anchors.valid,
    anchors,
  };
}
