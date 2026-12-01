/**
 * R2-FAC-3 — the last opening signature must not be enough to activate.
 *
 * `acceptFactory` and `applyFactorySignature` flipped the factory to `'active'`
 * through `commitOpening` with no chain evidence at all: an N-of-N signature set
 * over a funding transaction that was never mined (or was mined to a different
 * shape) advertised an operational factory. Activation now needs a verified
 * basis — funding evidence when a chain provider is supplied — and otherwise the
 * factory stays in `'opening'` with every signature retained, resumable once the
 * funding confirms. Factories with no provider (in-memory/tests) behave exactly
 * as before.
 */

import { atomsToAmount } from '@totemsdk/core';

import type { ChannelFactory, FactoryParticipant, WotsLeaseBundle } from '../types.js';
import {
  acceptFactory,
  activateFactoryWithChainEvidence,
  applyFactorySignature,
  createFactory,
} from '../factory.js';

const TOKEN = '0x00';
const FUNDING_COIN = '0x' + '44'.repeat(32);
const FUNDING_TX = '0x' + '55'.repeat(32);

const ALICE: FactoryParticipant = {
  partyId: 'alice',
  publicKeyDigest: '0x' + 'aa'.repeat(32),
  addressIndex: 0,
  contributionAmount: 1000n,
  settlementAddress: '0x' + 'a1'.repeat(32),
};
const BOB: FactoryParticipant = {
  partyId: 'bob',
  publicKeyDigest: '0x' + 'bb'.repeat(32),
  addressIndex: 1,
  contributionAmount: 500n,
  settlementAddress: '0x' + 'b2'.repeat(32),
};

function makeMockBundle(pkd: string): WotsLeaseBundle {
  return {
    leaseProvider: {
      reserveKeyUse: async () => ({
        reservationId: `res-${Math.random()}`,
        indices: { addressIndex: 0, l1: 0, l2: 0 },
        expiresAt: Date.now() + 60_000,
      }),
      commitKeyUse: async () => {},
      burnReservation: async () => {},
    },
    signer: { publicKeyDigest: pkd, sign: async () => new Uint8Array(64).fill(0x42) },
    verify: () => true,
  };
}

const ALICE_BUNDLE = makeMockBundle(ALICE.publicKeyDigest);
const BOB_BUNDLE = makeMockBundle(BOB.publicKeyDigest);

/** An opening with the proposer signed and the funding references filled in. */
async function fundedOpening(): Promise<ChannelFactory> {
  const factory = await createFactory([ALICE, BOB], TOKEN, ALICE_BUNDLE);
  expect(factory.status).toBe('opening');
  return { ...factory, fundingCoinId: FUNDING_COIN, fundingTxId: FUNDING_TX };
}

describe('R2-FAC-3: acceptFactory activation requires funding evidence', () => {
  it('stays opening when a chain provider cannot see the funding coin', async () => {
    const factory = await fundedOpening();
    const provider = {
      getCoin: jest.fn(async () => null),
      getTip: jest.fn(async () => ({ block: 100, hash: '0x' + '99'.repeat(32) })),
    } as never;

    const accepted = await acceptFactory(factory, BOB_BUNDLE, { chainProvider: provider, settlementAddress: BOB.settlementAddress });
    expect(accepted.status).toBe('opening');
    // Nothing is lost: the signature set is complete and the opening can resume.
    expect(Object.keys(accepted.pendingSignatures).sort()).toEqual(['alice', 'bob']);
    expect(accepted.currentSequence).toBe(0);
    expect(accepted.pendingCommitment).toBe(factory.pendingCommitment);
  });

  it('stays opening when the funding coin does not match the factory', async () => {
    const factory = await fundedOpening();
    const provider = {
      getCoin: jest.fn(async () => ({
        coinid: FUNDING_COIN,
        amount: atomsToAmount(1499n),
        address: factory.fundingAddress,
        tokenid: TOKEN,
        spent: false,
        created: '98',
      })),
      getTip: jest.fn(async () => ({ block: 100, hash: '0x' + '99'.repeat(32) })),
    } as never;

    const accepted = await acceptFactory(factory, BOB_BUNDLE, { chainProvider: provider, settlementAddress: BOB.settlementAddress });
    expect(accepted.status).toBe('opening');
  });

  it('activates once the funding coin is observed and matches', async () => {
    const factory = await fundedOpening();
    const provider = {
      getCoin: jest.fn(async () => ({
        coinid: FUNDING_COIN,
        amount: atomsToAmount(1500n),
        address: factory.fundingAddress,
        tokenid: TOKEN,
        spent: false,
        created: '98',
      })),
      getTip: jest.fn(async () => ({ block: 100, hash: '0x' + '99'.repeat(32) })),
    } as never;

    const accepted = await acceptFactory(factory, BOB_BUNDLE, { chainProvider: provider, settlementAddress: BOB.settlementAddress });
    expect(accepted.status).toBe('active');
    expect(accepted.currentSequence).toBe(1);
    expect(Object.keys(accepted.pendingSignatures)).toHaveLength(0);
  });

  it('keeps the in-memory path (no provider) unchanged', async () => {
    const factory = await fundedOpening();
    const accepted = await acceptFactory(factory, BOB_BUNDLE, { settlementAddress: BOB.settlementAddress });
    expect(accepted.status).toBe('active');
  });

  it('resumes a deferred activation through activateFactoryWithChainEvidence', async () => {
    const factory = await fundedOpening();
    const unobserved = {
      getCoin: jest.fn(async () => null),
      getTip: jest.fn(async () => ({ block: 100, hash: '0x' + '99'.repeat(32) })),
    } as never;
    const deferred = await acceptFactory(factory, BOB_BUNDLE, { chainProvider: unobserved, settlementAddress: BOB.settlementAddress });
    expect(deferred.status).toBe('opening');

    // Still unobserved: the retry keeps it in `opening` rather than activating.
    expect((await activateFactoryWithChainEvidence(deferred, unobserved)).status).toBe('opening');

    const observed = {
      getCoin: jest.fn(async () => ({
        coinid: FUNDING_COIN,
        amount: atomsToAmount(1500n),
        address: factory.fundingAddress,
        tokenid: TOKEN,
        spent: false,
        created: '98',
      })),
      getTip: jest.fn(async () => ({ block: 100, hash: '0x' + '99'.repeat(32) })),
    } as never;
    const activated = await activateFactoryWithChainEvidence(deferred, observed);
    expect(activated.status).toBe('active');
  });

  it('applyFactorySignature does not activate a chain-backed factory on its own', async () => {
    const factory = await fundedOpening();
    const provider = {
      getCoin: jest.fn(async () => ({
        coinid: FUNDING_COIN,
        amount: atomsToAmount(1500n),
        address: factory.fundingAddress,
        tokenid: TOKEN,
        spent: false,
        created: '98',
      })),
      getTip: jest.fn(async () => ({ block: 100, hash: '0x' + '99'.repeat(32) })),
    } as never;

    const merged = applyFactorySignature(factory, 'bob', new Uint8Array(64).fill(0x02), { chainProvider: provider, settlementAddress: BOB.settlementAddress });
    expect(merged.status).toBe('opening');
    expect(Object.keys(merged.pendingSignatures).sort()).toEqual(['alice', 'bob']);
    // Synchronous merge cannot read the chain, so it did not silently trust it.
    expect(provider.getCoin).not.toHaveBeenCalled();

    expect((await activateFactoryWithChainEvidence(merged, provider)).status).toBe('active');
  });

  it('applyFactorySignature activates on supplied evidence, and refuses mismatched evidence', async () => {
    const factory = await fundedOpening();
    const matching = {
      coinId: FUNDING_COIN,
      address: factory.fundingAddress,
      amount: 1500n,
      tokenId: TOKEN,
      spent: false,
      confirmations: 3,
    };
    expect(applyFactorySignature(factory, 'bob', new Uint8Array(64).fill(0x02), {
      fundingEvidence: matching,
    }).status).toBe('active');

    expect(() => applyFactorySignature(factory, 'bob', new Uint8Array(64).fill(0x02), {
      fundingEvidence: { ...matching, amount: 1499n },
    })).toThrow(/not the factory total/);
  });
});

describe('R2-FAC-3: activation is refused without all signatures', () => {
  it('does not let a partial signature set be activated by the helper', async () => {
    const factory = await createFactory([ALICE, BOB], TOKEN, ALICE_BUNDLE);
    const provider = {
      getCoin: jest.fn(async () => null),
      getTip: jest.fn(async () => ({ block: 100, hash: '0x' + '99'.repeat(32) })),
    } as never;
    await expect(activateFactoryWithChainEvidence(factory, provider))
      .rejects.toThrow(/requires every participant signature/);
  });
});
