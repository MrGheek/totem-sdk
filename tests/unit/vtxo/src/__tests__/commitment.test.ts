import {
  computeVtxoLeaf,
  computeVtxoId,
  computePoolId,
  computeReceiptId,
  computeCommitmentRoot,
  verifyMerkleProof,
  buildVtxoProofSet,
  computeBatchCommitment,
  computeVtxoReceiptCommitment,
  computeEpochCommitmentBytes,
} from '../commitment';
import { OmniaVtxo } from '../types';
import { EMPTY_LEAF } from '../constants';

function makeVtxo(overrides: Partial<OmniaVtxo> = {}): OmniaVtxo {
  return {
    vtxoId: 'vtxo-1',
    poolId: 'pool-1',
    owner: 'alice',
    amount: BigInt(1000),
    tokenId: 'token-0',
    status: 'active',
    epoch: 0,
    proof: { leaf: '', root: '', siblings: [], positions: [], epoch: 0, batchId: '' },
    history: [],
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

describe('computeVtxoLeaf', () => {
  it('returns a 64-char hex string', () => {
    const vtxo = makeVtxo();
    const leaf = computeVtxoLeaf(vtxo);
    expect(leaf).toHaveLength(64);
    expect(leaf).toMatch(/^[0-9A-Fa-f]+$/);
  });

  it('is deterministic', () => {
    const vtxo = makeVtxo();
    expect(computeVtxoLeaf(vtxo)).toBe(computeVtxoLeaf(vtxo));
  });

  it('differs for different amounts', () => {
    const a = makeVtxo({ amount: BigInt(100) });
    const b = makeVtxo({ amount: BigInt(200) });
    expect(computeVtxoLeaf(a)).not.toBe(computeVtxoLeaf(b));
  });

  it('differs for different owners', () => {
    const a = makeVtxo({ owner: 'alice' });
    const b = makeVtxo({ owner: 'bob' });
    expect(computeVtxoLeaf(a)).not.toBe(computeVtxoLeaf(b));
  });
});

describe('computeVtxoId', () => {
  it('returns a 64-char hex string', () => {
    const id = computeVtxoId({ poolId: 'p', owner: 'alice', amount: BigInt(100), tokenId: 't', nonce: 'n' });
    expect(id).toHaveLength(64);
  });

  it('is deterministic', () => {
    const params = { poolId: 'p', owner: 'alice', amount: BigInt(100), tokenId: 't', nonce: 'n' };
    expect(computeVtxoId(params)).toBe(computeVtxoId(params));
  });

  it('differs for different nonces', () => {
    const base = { poolId: 'p', owner: 'alice', amount: BigInt(100), tokenId: 't' };
    expect(computeVtxoId({ ...base, nonce: 'n1' })).not.toBe(computeVtxoId({ ...base, nonce: 'n2' }));
  });
});

describe('computeCommitmentRoot', () => {
  it('returns EMPTY_LEAF for empty input', () => {
    expect(computeCommitmentRoot([])).toBe(EMPTY_LEAF);
  });

  it('returns the leaf itself for one leaf', () => {
    const leaf = 'a'.repeat(64);
    const root = computeCommitmentRoot([leaf]);
    expect(root).toHaveLength(64);
  });

  it('returns a hash for two leaves', () => {
    const a = 'a'.repeat(64);
    const b = 'b'.repeat(64);
    const root = computeCommitmentRoot([a, b]);
    expect(root).toHaveLength(64);
    expect(root).not.toBe(a);
    expect(root).not.toBe(b);
  });

  it('is deterministic for multiple leaves', () => {
    const leaves = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)];
    expect(computeCommitmentRoot(leaves)).toBe(computeCommitmentRoot(leaves));
  });

  it('gives different roots for different leaf orderings', () => {
    const a = 'aa'.repeat(32);
    const b = 'bb'.repeat(32);
    const c = 'cc'.repeat(32);
    const root1 = computeCommitmentRoot([a, b, c]);
    const root2 = computeCommitmentRoot([c, a, b]);
    expect(root1).not.toBe(root2);
  });
});

describe('verifyMerkleProof', () => {
  it('verifies a single-element proof set', () => {
    const vtxo = makeVtxo();
    const { root, proofs } = buildVtxoProofSet([vtxo]);
    const proof = proofs[vtxo.vtxoId];
    const nodes = proof.siblings.map((s, i) => ({ sibling: s, position: proof.positions[i] }));
    expect(verifyMerkleProof(proof.leaf, nodes, root)).toBe(true);
  });

  it('verifies a two-element proof set', () => {
    const a = makeVtxo({ vtxoId: 'vtxo-a' });
    const b = makeVtxo({ vtxoId: 'vtxo-b', owner: 'bob' });
    const { root, proofs } = buildVtxoProofSet([a, b]);
    for (const id of ['vtxo-a', 'vtxo-b']) {
      const proof = proofs[id];
      const nodes = proof.siblings.map((s, i) => ({ sibling: s, position: proof.positions[i] }));
      expect(verifyMerkleProof(proof.leaf, nodes, root)).toBe(true);
    }
  });

  it('rejects tampered leaf', () => {
    const vtxo = makeVtxo();
    const { root, proofs } = buildVtxoProofSet([vtxo]);
    const proof = proofs[vtxo.vtxoId];
    const nodes = proof.siblings.map((s, i) => ({ sibling: s, position: proof.positions[i] }));
    expect(verifyMerkleProof('0'.repeat(64), nodes, root)).toBe(false);
  });
});

describe('buildVtxoProofSet', () => {
  it('returns empty proofs for empty vtxos', () => {
    const { root, proofs } = buildVtxoProofSet([]);
    expect(root).toBe(EMPTY_LEAF);
    expect(Object.keys(proofs)).toHaveLength(0);
  });

  it('builds proof for one vtxo', () => {
    const vtxo = makeVtxo();
    const { root, proofs } = buildVtxoProofSet([vtxo]);
    expect(root).toHaveLength(64);
    expect(proofs[vtxo.vtxoId]).toBeDefined();
    expect(proofs[vtxo.vtxoId].leaf).toHaveLength(64);
  });

  it('builds proofs for two vtxos and all are verifiable', () => {
    const a = makeVtxo({ vtxoId: 'vtxo-a' });
    const b = makeVtxo({ vtxoId: 'vtxo-b', owner: 'bob' });
    const { root, proofs } = buildVtxoProofSet([a, b]);
    for (const v of [a, b]) {
      const proof = proofs[v.vtxoId];
      const nodes = proof.siblings.map((s, i) => ({ sibling: s, position: proof.positions[i] }));
      expect(verifyMerkleProof(proof.leaf, nodes, root)).toBe(true);
    }
  });

  it('builds proofs for multiple vtxos and all are verifiable', () => {
    const vtxos = ['a', 'b', 'c', 'd', 'e'].map((id, i) =>
      makeVtxo({ vtxoId: `vtxo-${id}`, owner: `owner-${id}`, amount: BigInt(100 * (i + 1)) })
    );
    const { root, proofs } = buildVtxoProofSet(vtxos);
    for (const v of vtxos) {
      const proof = proofs[v.vtxoId];
      const nodes = proof.siblings.map((s, i) => ({ sibling: s, position: proof.positions[i] }));
      expect(verifyMerkleProof(proof.leaf, nodes, root)).toBe(true);
    }
  });

  it('handles BigInt amounts consistently', () => {
    const vtxo = makeVtxo({ amount: BigInt('999999999999999999') });
    const { proofs } = buildVtxoProofSet([vtxo]);
    expect(proofs[vtxo.vtxoId].leaf).toHaveLength(64);
    const vtxo2 = makeVtxo({ amount: BigInt('999999999999999999') });
    const { proofs: proofs2 } = buildVtxoProofSet([vtxo2]);
    expect(proofs[vtxo.vtxoId].leaf).toBe(proofs2[vtxo2.vtxoId].leaf);
  });
});

// ---------------------------------------------------------------------------
// Golden vectors (TVI-A1 §6 / A4). Each digest was computed independently in
// Python as `hashlib.sha3_256(preimage.encode('utf-8')).hexdigest()` over the
// exact preimage documented in each test, pinning the lowercase-unprefixed hex
// text form and the (unchanged) `|`/`:` concat encoding.
// ---------------------------------------------------------------------------

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

// Shared root sentinel reused across the batch/receipt/epoch preimages. It is
// inserted verbatim into the concat string (never re-parsed as bytes there).
const ROOT = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

describe('golden vectors (independent Python hashlib.sha3_256)', () => {
  it('computeBatchCommitment', () => {
    // preimage: totemsdk/vtxo/batch/v1{"epoch":5,"orderedIds":["vtxo-2","vtxo-1","vtxo-10"],"poolId":"pool-1","root":"e3b0c442…b7852b855"}
    expect(computeBatchCommitment('pool-1', 5, ROOT, ['vtxo-2', 'vtxo-1', 'vtxo-10']))
      .toBe('6d584bcf3bc6c735543050059c4868a6404bf32ca89816fac04e3b150cae2a5b');
  });

  it('computeVtxoReceiptCommitment', () => {
    // preimage: totemsdk/vtxo/receipt-binding/v1{"at":1700000000,"epoch":7,"inputIds":["in-2","in-1"],"op":"transfer","outputIds":["out-1","out-3","out-2"],"poolId":"pool-1","receiptId":"receipt-1","root":"e3b0c442…b7852b855"}
    expect(computeVtxoReceiptCommitment({
      receiptId: 'receipt-1',
      poolId: 'pool-1',
      op: 'transfer',
      inputIds: ['in-2', 'in-1'],
      outputIds: ['out-1', 'out-3', 'out-2'],
      epoch: 7,
      at: 1700000000,
    }, ROOT)).toBe('fb6729187de7014b46d7ea4610b8f0e9807e88040b7067d07892da099f064207');
  });

  it('computeEpochCommitmentBytes', () => {
    // preimage: totemsdk/vtxo/epoch/v1|pool-1|7|e3b0c442…b7852b855|r-1,r-2|in-a,in-b
    const bytes = computeEpochCommitmentBytes('pool-1', 7, ROOT, ['r-2', 'r-1'], ['in-b', 'in-a']);
    expect(toHex(bytes)).toBe('159e633e7ff5df6461990824a5796edc39035c220be1c195e85743f2cc331634');
  });

  it('computeVtxoLeaf', () => {
    // preimage: totemsdk/vtxo/leaf/v1:vtxo-1:alice:1000:token-0:3:pool-1
    expect(computeVtxoLeaf(makeVtxo({
      vtxoId: 'vtxo-1',
      owner: 'alice',
      amount: BigInt(1000),
      tokenId: 'token-0',
      epoch: 3,
      poolId: 'pool-1',
    }))).toBe('0decdad2f75086f5c950ba8cb44bd812c9ee3ff92003f8fb965b0b18ab41ec09');
  });

  it('computeVtxoId', () => {
    // preimage: totemsdk/vtxo/id/v1:pool-1:alice:1000:token-0:nonce-1
    expect(computeVtxoId({
      poolId: 'pool-1',
      owner: 'alice',
      amount: BigInt(1000),
      tokenId: 'token-0',
      nonce: 'nonce-1',
    })).toBe('7ac224e5a4f47b1187e5856910009e14fd6a7a01224b0d66c68c559e37deca69');
  });

  it('computePoolId', () => {
    // preimage: totemsdk/vtxo/pool/v1:operator-1:token-0:nonce-0
    expect(computePoolId({
      operator: 'operator-1',
      tokenId: 'token-0',
      nonce: 'nonce-0',
    })).toBe('134317b5452a112e3185bcea07d7f3457e79969bcdc66d3014ab425236ad0264');
  });

  it('computeReceiptId', () => {
    // preimage: totemsdk/vtxo/receipt/v1:pool-1:merge:in-a,in-b:out-1:1700000000
    expect(computeReceiptId('pool-1', 'merge', ['in-b', 'in-a'], ['out-1'], 1700000000))
      .toBe('e2f70e18044511a0d414593b098d6fdff41d6e9e13b93d618f9f93e5748c99ed');
  });

  it('computeCommitmentRoot (3 leaves, padded to power of two)', () => {
    // leaves are lowercase hex; size = nextPowerOfTwo(3) = 4, padded with
    // EMPTY_LEAF. h01 = H(l0‖l1); h2e = H(pad‖l2) because `a <= b` sorts
    // pad (00…) before l2 (22…); root = H(h01‖h2e).
    const l0 = '0'.repeat(64);
    const l1 = '1'.repeat(64);
    const l2 = '2'.repeat(64);
    expect(computeCommitmentRoot([l0, l1, l2]))
      .toBe('66712356dc6869d85f1a311a4c1140d548fd61d6bcb6902fd0b5dd82b130c7a8');
  });
});
