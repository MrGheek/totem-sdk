/**
 * The host's default verifiers are real checks, not pass-throughs.
 *
 * `createOmniaHost` supplies both of these at construction; these tests pin the
 * behaviour they promise: recovery evidence must be an included transaction
 * paying the position's own address, and a VTXO claim signer must be a key that
 * actually verifies the signature over the claim preimage.
 */

import os from 'node:os';
import { amountToAtoms, bytesToHex, sha3_256 } from '@totemsdk/core';
import type { LiquidityPosition } from '@totemsdk/liquidity-bond';
import {
  computeVtxoClaimPreimage,
  verifyVtxoClaim,
  type OmniaVtxo,
  type VtxoClaimContext,
  type VtxoClaimWitness,
} from '@totemsdk/vtxo';
import {
  createChainAllocationRecoveryVerifier,
  createChainVtxoClaimVerifier,
} from '../verifiers.js';
import { loadConfigFromEnv } from '../config.js';
import { createHostSigning } from '../signing.js';

const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const LP_ADDRESS = '0x' + '12'.repeat(32);
const OTHER_ADDRESS = '0x' + '34'.repeat(32);
const RECOVERY_TX = '0x' + '56'.repeat(32);
const RECOVERED = amountToAtoms('1');

function position(): LiquidityPosition {
  return {
    positionId: 'position-1',
    poolId: 'pool-1',
    lpAddress: LP_ADDRESS,
    asset: 'MINIMA',
    amount: RECOVERED,
    purpose: 'community-liquidity',
    status: 'active',
    lockTerms: { lockDurationBlocks: 10 } as LiquidityPosition['lockTerms'],
    funding: {
      utxoRef: '0x' + '78'.repeat(32),
      tokenId: '0x00',
      amount: RECOVERED,
      status: 'chain-confirmed',
    },
    createdAt: 1,
  } as unknown as LiquidityPosition;
}

function chainWith(
  transaction: { block?: number; outputs: Array<{ address: string; amount: string; tokenId?: string }> } | null,
) {
  return {
    getTip: async () => ({ block: 10, hash: '0x01' }),
    getTransaction: jest.fn(async (txpowid: string) => (
      transaction ? { txpowid, inputs: [], ...transaction } : null
    )),
  };
}

describe('chain-backed allocation recovery verifier', () => {
  it('accepts an included transaction that pays the position address, and rejects everything else', async () => {
    const claim = {
      positionId: 'position-1',
      allocationId: 'allocation-1',
      amount: RECOVERED,
      evidenceRef: RECOVERY_TX,
      recoveredAmount: RECOVERED,
    };
    const accepting = createChainAllocationRecoveryVerifier({
      chainProvider: chainWith({
        block: 8,
        outputs: [{ address: LP_ADDRESS, amount: '1', tokenId: '0x00' }],
      }),
      positionOf: () => position(),
    });
    await expect(accepting(claim)).resolves.toEqual({ valid: true });

    const wrongAddress = createChainAllocationRecoveryVerifier({
      chainProvider: chainWith({
        block: 8,
        outputs: [{ address: OTHER_ADDRESS, amount: '1', tokenId: '0x00' }],
      }),
      positionOf: () => position(),
    });
    await expect(wrongAddress(claim)).resolves.toMatchObject({ valid: false });
    expect((await wrongAddress(claim)).reason).toMatch(/less than the claimed/);

    // A transaction the chain does not know, or one that is not in a block, is
    // not recovery evidence.
    const missing = createChainAllocationRecoveryVerifier({
      chainProvider: chainWith(null),
      positionOf: () => position(),
    });
    await expect(missing(claim)).resolves.toMatchObject({ valid: false });

    const unmined = createChainAllocationRecoveryVerifier({
      chainProvider: chainWith({
        outputs: [{ address: LP_ADDRESS, amount: '1', tokenId: '0x00' }],
      }),
      positionOf: () => position(),
    });
    expect((await unmined(claim)).reason).toMatch(/not included in a block/);

    // A provider that cannot read transaction bodies leaves recovery unproven.
    const noBodies = createChainAllocationRecoveryVerifier({
      chainProvider: { getTip: async () => ({ block: 10, hash: '0x01' }) },
      positionOf: () => position(),
    });
    expect((await noBodies(claim)).reason).toMatch(/chain provider/);
  });
});

describe('chain-backed VTXO claim verifier', () => {
  it('verifies a WOTS signature over the claim preimage against the claimed signer key', async () => {
    const signing = createHostSigning(loadConfigFromEnv({
      OMNIA_HOST_SEED: '0x' + 'ab'.repeat(32),
      OMNIA_HOST_DB: `${os.tmpdir()}/omnia-verifiers-${suffix}.sqlite`,
      OMNIA_LOCAL_ADDRESS_INDEX: '0',
    }));
    const preimage = new TextEncoder().encode('totemsdk/vtxo/claim/v1|claim');
    // WOTS signs a 32-byte digest; the claim verifier hashes the canonical
    // preimage to the repository's SHA3-256 before checking the signature.
    const signature = await signing.signer.sign(sha3_256(preimage), { addressIndex: 0, l1: 0, l2: 0 });

    const verify = createChainVtxoClaimVerifier();
    await expect(verify({ signer: signing.publicKeyDigest, preimage, signature }))
      .resolves.toBe(true);
    // Another key cannot claim the same signature.
    await expect(verify({ signer: '0x' + 'ff'.repeat(32), preimage, signature }))
      .resolves.toBe(false);
    // The same signature does not cover a different preimage.
    await expect(verify({
      signer: signing.publicKeyDigest,
      preimage: new TextEncoder().encode('a different claim'),
      signature,
    })).resolves.toBe(false);

    // An address-shaped signer resolves its key through the chain provider.
    const verifyAddress = createChainVtxoClaimVerifier({
      chainProvider: {
        getAddressInfo: async (address: string) => (
          address === signing.address
            ? { address, publickey: signing.publicKeyDigest, script: 'RETURN TRUE' }
            : null
        ),
      },
    });
    await expect(verifyAddress({ signer: signing.address, preimage, signature }))
      .resolves.toBe(true);
    await expect(verifyAddress({ signer: OTHER_ADDRESS, preimage, signature }))
      .resolves.toBe(false);
  }, 30_000);

  it('authorizes a claim through the VTXO package with the host-supplied verifier', async () => {
    const signing = createHostSigning(loadConfigFromEnv({
      OMNIA_HOST_SEED: '0x' + 'cd'.repeat(32),
      OMNIA_HOST_DB: `${os.tmpdir()}/omnia-verifiers-claim-${suffix}.sqlite`,
      OMNIA_LOCAL_ADDRESS_INDEX: '0',
    }));
    const vtxo = {
      vtxoId: 'vtxo-1',
      poolId: 'pool-1',
      tokenId: '0x00',
      amount: 1_000n,
      owner: signing.publicKeyDigest,
      status: 'active',
      epoch: 1,
      history: [],
      createdAt: 1,
      updatedAt: 1,
    } as unknown as OmniaVtxo;
    const witness: VtxoClaimWitness = { signers: [signing.publicKeyDigest] };
    const context: VtxoClaimContext = { block: 5 };
    const preimage = computeVtxoClaimPreimage(vtxo, witness, context, signing.publicKeyDigest);
    const signature = await signing.signer.sign(sha3_256(preimage), { addressIndex: 0, l1: 0, l2: 0 });

    const valid = await verifyVtxoClaim(
      vtxo,
      { ...witness, signatures: [{ signer: signing.publicKeyDigest, signature: '0x' + bytesToHex(signature) }] },
      context,
      { verifySignature: createChainVtxoClaimVerifier(), chainTip: 10 },
    );
    expect(valid.valid).toBe(true);
    expect(valid.verifiedSigners).toEqual([signing.publicKeyDigest]);

    // A bare signer name list is still a claim, not a proof.
    const bare = await verifyVtxoClaim(vtxo, witness, context, {
      verifySignature: createChainVtxoClaimVerifier(),
      chainTip: 10,
    });
    expect(bare.valid).toBe(false);
  }, 30_000);
});
