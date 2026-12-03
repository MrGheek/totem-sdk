import {
  addAnchor,
  addProof,
  createProofGraph,
  findAnchorsByStatus,
  findProofsByAnchor,
  findAnchorsForSubject,
  getAnchorHistory,
  getAnchorStatus,
  getUnconfirmedAnchors,
  verifyProofGraphAnchors,
} from '../index';
import type { AnchorVerifier, ProofGraphAnchorStatus } from '../index';
import type { SignedProof } from '@totemsdk/proof';

const proof = {
  proofId: 'totem:proof:anchor-test',
  kind: 'attestation',
  subject: { id: 'totem:subject:anchor', kind: 'device' },
  issuer: 'MxIssuer',
  issuedAt: 1,
  signature: { address: 'MxIssuer', publicKey: '00', signature: '00' },
} as unknown as SignedProof;

function graphWithAnchors() {
  let graph = addProof(createProofGraph(), proof);
  graph = addAnchor(graph, {
    hash: 'hash-confirmed',
    provider: 'minima-node',
    txId: 'tx-confirmed',
    status: 'confirmed',
    chainId: 'minima',
    confirmations: 3,
    proofId: proof.proofId,
  });
  graph = addAnchor(graph, {
    hash: 'hash-pending',
    provider: 'minima-node',
    status: 'pending',
    proofId: proof.proofId,
  });
  return graph;
}

describe('proofgraph anchor status', () => {
  it('defaults and filters anchor status', () => {
    const graph = graphWithAnchors();
    expect(getAnchorStatus(graph, 'hash-confirmed')).toBe('confirmed');
    expect(getAnchorStatus(graph, 'hash-pending')).toBe('pending');
    expect(getAnchorStatus(graph, 'missing')).toBeNull();
    expect(findAnchorsByStatus(graph, 'confirmed').map((n) => n.refId)).toEqual(['hash-confirmed']);
    expect(getUnconfirmedAnchors(graph).map((n) => n.refId)).toEqual(['hash-pending']);
  });

  it('reverse-resolves proofs and keeps history', () => {
    const graph = graphWithAnchors();
    expect(findProofsByAnchor(graph, 'hash-confirmed').map((n) => n.refId)).toEqual([proof.proofId]);
    expect(getAnchorHistory(graph, proof.proofId).map((n) => n.refId)).toEqual([
      'hash-confirmed',
      'hash-pending',
    ]);
  });

  it('verifies only anchors with a tx id by default', async () => {
    const graph = graphWithAnchors();
    const seen: string[] = [];
    const verifier: AnchorVerifier = {
      async verify(anchor) {
        seen.push(anchor.hash);
        return { valid: anchor.txId === 'tx-confirmed' };
      },
    };
    const result = await verifyProofGraphAnchors(graph, verifier);
    expect(result.checked).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.valid).toBe(true);
    expect(seen).toEqual(['hash-confirmed']);
  });

  it('fails closed when a verifier rejects an anchor', async () => {
    const graph = graphWithAnchors();
    const verifier: AnchorVerifier = {
      async verify(anchor) {
        return { valid: anchor.hash === 'hash-confirmed', status: 'confirmed' as ProofGraphAnchorStatus };
      },
    };
    const result = await verifyProofGraphAnchors(graph, verifier, { requireTxId: false });
    expect(result.checked).toBe(2);
    expect(result.valid).toBe(false);
    expect(result.invalidAnchors).toEqual(['hash-pending']);
  });
});


describe('cross-service anchor subjects', () => {
  it('links an anchor to an Omnia channel and a VTXO pool without new edge types', () => {
    let graph = createProofGraph();
    graph = addAnchor(graph, {
      hash: 'hash-omnia',
      provider: 'minima-node',
      txId: 'tx-omnia',
      status: 'confirmed',
      subjectKind: 'omnia-channel',
      subjectId: 'channel-abc',
    });
    graph = addAnchor(graph, {
      hash: 'hash-vtxo',
      provider: 'minima-node',
      txId: 'tx-vtxo',
      status: 'confirmed',
      subjectKind: 'vtxo-pool',
      subjectId: 'pool-xyz',
    });
    expect(findAnchorsForSubject(graph, 'channel-abc').map((n) => n.refId)).toEqual(['hash-omnia']);
    expect(findAnchorsForSubject(graph, 'pool-xyz').map((n) => n.refId)).toEqual(['hash-vtxo']);
    expect(graph.nodes.find((n) => n.refId === 'channel-abc')?.type).toBe('subject');
    expect(graph.edges.filter((e) => e.type === 'supports').map((e) => e.to)).toEqual([
      'channel-abc',
      'pool-xyz',
    ]);
  });
});
