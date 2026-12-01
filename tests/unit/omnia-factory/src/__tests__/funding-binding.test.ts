/**
 * R2-FAC-2 — funding evidence must be bound to *this* factory.
 *
 * OMN-169 checked address + raw amount + token + unspent + depth. None of those
 * facts is factory-specific: the factory address is derived from the party set
 * and the amount from the total contribution, so any other coin those parties
 * ever paid to the same script — or a look-alike coin an attacker funded — passed
 * every check. These tests pin the two facts that do identify the factory:
 *
 *   1. the committed state the funding output is seeded with (party root,
 *      balance root, escape block, per-party balances), and
 *   2. the funding transaction body, when the provider can serve it: it must
 *      create the funding coin and spend exactly the factory's funding plan.
 *
 * A fact the code cannot prove fails closed (no activation), never open.
 */

import { atomsToAmount } from '@totemsdk/core';

import type { ChannelFactory, FactoryParticipant } from '../types.js';
import {
  assertFactoryFinalized,
  assertFactoryFinalizedWithChain,
  readFactoryFundingEvidence,
} from '../factory.js';
import {
  computeFactoryBalanceRoot,
  computeFactoryPartyRoot,
  FACTORY_BALANCE_PORT_BASE,
  FACTORY_BALANCE_ROOT_PORT,
  FACTORY_ESCAPE_PORT,
  FACTORY_PARTY_ROOT_PORT,
} from '../script.js';

const PKD_A = '0x' + '11'.repeat(32);
const PKD_B = '0x' + '22'.repeat(32);
const ADDRESS = '0x' + '33'.repeat(32);
const FUNDING_COIN = '0x' + '44'.repeat(32);
const FUNDING_TX = '0x' + '55'.repeat(32);
const ALICE_FUNDING_COIN = '0x' + '66'.repeat(32);
const BOB_FUNDING_COIN = '0x' + '77'.repeat(32);
const ESCAPE_BLOCK = 356;

const ALICE: FactoryParticipant = {
  partyId: 'alice',
  publicKeyDigest: PKD_A,
  addressIndex: 0,
  contributionAmount: 120n,
  fundingCoinId: ALICE_FUNDING_COIN,
};
const BOB: FactoryParticipant = {
  partyId: 'bob',
  publicKeyDigest: PKD_B,
  addressIndex: 1,
  contributionAmount: 80n,
  fundingCoinId: BOB_FUNDING_COIN,
};
const ALLOCATIONS = { alice: 120n, bob: 80n };

/** State ports a real funding output carries (OMN-060 seeds them at funding). */
function fundingState(
  participants: FactoryParticipant[] = [ALICE, BOB],
  allocations: Record<string, bigint> = ALLOCATIONS,
  escapeBlock = ESCAPE_BLOCK,
): unknown[] {
  return [
    ...allocations
      ? participants.map((participant, index) => ({
          port: FACTORY_BALANCE_PORT_BASE + index,
          value: (allocations[participant.partyId] ?? 0n).toString(),
          type: 'number',
        }))
      : [],
    { port: FACTORY_ESCAPE_PORT, value: String(escapeBlock), type: 'number' },
    { port: FACTORY_PARTY_ROOT_PORT, value: computeFactoryPartyRoot(participants), type: 'hex' },
    { port: FACTORY_BALANCE_ROOT_PORT, value: computeFactoryBalanceRoot(allocations), type: 'hex' },
  ];
}

function base(over: Partial<ChannelFactory> = {}): ChannelFactory {
  return {
    factoryId: 'factory-1',
    participants: [ALICE, BOB],
    totalValue: 200n,
    tokenId: '0x00',
    tokenScale: 0,
    allocations: { ...ALLOCATIONS },
    virtualChannels: [],
    currentSequence: 1,
    status: 'active',
    stateLog: [
      { sequence: 0, timestamp: 1, event: 'create', allocations: { ...ALLOCATIONS }, virtualChannelIds: [] },
      { sequence: 1, timestamp: 2, event: 'accept', allocations: { ...ALLOCATIONS }, virtualChannelIds: [] },
    ],
    fundingScript: 'RETURN TRUE',
    fundingAddress: ADDRESS,
    fundingTxId: FUNDING_TX,
    fundingCoinId: FUNDING_COIN,
    escapeBlock: ESCAPE_BLOCK,
    pendingSignatures: {},
    ...over,
  } as ChannelFactory;
}

/** An opening whose two signatures the override verifier accepts. */
function activation() {
  const known = base({
    status: 'opening',
    currentSequence: 0,
    stateLog: [base().stateLog[0]!],
    pendingCommitment: 'ab'.repeat(32),
    pendingSignatures: {
      alice: new Uint8Array(1088).fill(0x01),
      bob: new Uint8Array(1088).fill(0x02),
    },
    fundingTxId: FUNDING_TX,
    fundingCoinId: FUNDING_COIN,
  });
  const committed: ChannelFactory = {
    ...known,
    status: 'active',
    currentSequence: 1,
    pendingCommitment: undefined,
    pendingSignatures: {},
    stateLog: [
      ...known.stateLog,
      { sequence: 1, timestamp: 3, event: 'accept', allocations: { ...ALLOCATIONS }, virtualChannelIds: [] },
    ],
  };
  return { known, committed };
}

function evidence(over: Record<string, unknown> = {}) {
  return {
    coinId: FUNDING_COIN,
    address: ADDRESS,
    amount: 200n,
    tokenId: '0x00',
    spent: false,
    confirmations: 4,
    state: fundingState(),
    ...over,
  };
}

/** The funding transaction that really funded this factory. */
function fundingTransaction(over: Record<string, unknown> = {}) {
  return {
    txpowid: FUNDING_TX,
    inputs: [{ coinId: ALICE_FUNDING_COIN }, { coinId: BOB_FUNDING_COIN }],
    outputs: [
      {
        coinId: FUNDING_COIN,
        address: ADDRESS,
        amount: atomsToAmount(200n),
        tokenId: '0x00',
      },
    ],
    ...over,
  };
}

const ACTIVATION_OPTS = { requireFundingEvidence: true, verify: () => true } as const;

describe('R2-FAC-2: funding evidence is bound to the factory commitment', () => {
  it('activates a coin whose committed state is this factory\'s (positive control)', () => {
    const { known, committed } = activation();
    const result = assertFactoryFinalized(known, committed, undefined, {
      ...ACTIVATION_OPTS,
      fundingEvidence: evidence({ transaction: fundingTransaction() }),
    });
    expect(result.status).toBe('active');
  });

  it('rejects a coin committed to a different party set', () => {
    const { known, committed } = activation();
    const foreign = [ALICE, { ...BOB, partyId: 'mallory' }];
    expect(() => assertFactoryFinalized(known, committed, undefined, {
      ...ACTIVATION_OPTS,
      fundingEvidence: evidence({ state: fundingState(foreign) }),
    })).toThrow(/party root/);
  });

  it('rejects a coin committed to a different allocation split', () => {
    const { known, committed } = activation();
    const otherSplit = { alice: 100n, bob: 100n };
    expect(() => assertFactoryFinalized(known, committed, undefined, {
      ...ACTIVATION_OPTS,
      fundingEvidence: evidence({ state: fundingState([ALICE, BOB], otherSplit) }),
    })).toThrow(/balance root/);

    // A per-party balance port that disagrees with the committed split is the
    // same failure one level down: the covenant pays these ports, so a coin with
    // someone else's ports is someone else's coin.
    const tampered = fundingState().map((entry) => {
      const port = (entry as { port: number }).port;
      return port === FACTORY_BALANCE_PORT_BASE
        ? { port, value: '1', type: 'number' }
        : entry;
    });
    expect(() => assertFactoryFinalized(known, committed, undefined, {
      ...ACTIVATION_OPTS,
      fundingEvidence: evidence({ state: tampered }),
    })).toThrow(/balance for 'alice'/);
  });

  it('rejects a coin funded at a different escape block', () => {
    const { known, committed } = activation();
    expect(() => assertFactoryFinalized(known, committed, undefined, {
      ...ACTIVATION_OPTS,
      fundingEvidence: evidence({ state: fundingState([ALICE, BOB], ALLOCATIONS, ESCAPE_BLOCK + 100) }),
    })).toThrow(/escape block/);
  });

  it('rejects a state-storing coin whose state the provider did not serve', () => {
    const { known, committed } = activation();
    expect(() => assertFactoryFinalized(known, committed, undefined, {
      ...ACTIVATION_OPTS,
      fundingEvidence: evidence({ state: undefined, storeState: true }),
    })).toThrow(/did not serve it/);

    // A coin with state that is missing a required port is equally unprovable.
    const missingPartyRoot = fundingState().filter(
      (entry) => (entry as { port: number }).port !== FACTORY_PARTY_ROOT_PORT,
    );
    expect(() => assertFactoryFinalized(known, committed, undefined, {
      ...ACTIVATION_OPTS,
      fundingEvidence: evidence({ state: missingPartyRoot }),
    })).toThrow(/no STATE\(111\) party root/);
  });

  it('rejects a funding transaction that does not create the funding coin', () => {
    const { known, committed } = activation();
    expect(() => assertFactoryFinalized(known, committed, undefined, {
      ...ACTIVATION_OPTS,
      fundingEvidence: evidence({
        transaction: fundingTransaction({
          outputs: [{
            coinId: '0x' + '99'.repeat(32),
            address: '0x' + '98'.repeat(32),
            amount: atomsToAmount(200n),
            tokenId: '0x00',
          }],
        }),
      }),
    })).toThrow(/does not create the factory funding coin/);
  });

  it('rejects a funding transaction that spends coins outside the funding plan', () => {
    const { known, committed } = activation();
    expect(() => assertFactoryFinalized(known, committed, undefined, {
      ...ACTIVATION_OPTS,
      fundingEvidence: evidence({
        transaction: fundingTransaction({
          inputs: [{ coinId: ALICE_FUNDING_COIN }, { coinId: '0x' + '99'.repeat(32) }],
        }),
      }),
    })).toThrow(/not part of the factory funding plan/);

    // Leaving out a planned input is the same mismatch viewed from the other side.
    expect(() => assertFactoryFinalized(known, committed, undefined, {
      ...ACTIVATION_OPTS,
      fundingEvidence: evidence({ transaction: fundingTransaction({ inputs: [{ coinId: ALICE_FUNDING_COIN }] }) }),
    })).toThrow(/does not spend the planned funding coin/);
  });

  it('rejects an invisible funding transaction body (fail closed)', () => {
    const { known, committed } = activation();
    expect(() => assertFactoryFinalized(known, committed, undefined, {
      ...ACTIVATION_OPTS,
      fundingEvidence: evidence({ transaction: null }),
    })).toThrow(/cannot be tied to this factory/);
  });

  it('reads lineage from the chain and rejects a foreign transaction', async () => {
    const { known, committed } = activation();
    const provider = {
      getCoin: jest.fn(async () => ({
        coinid: FUNDING_COIN,
        amount: atomsToAmount(200n),
        address: ADDRESS,
        tokenid: '0x00',
        spent: false,
        created: '98',
        state: fundingState(),
      })),
      getTip: jest.fn(async () => ({ block: 100, hash: '0x' + '97'.repeat(32) })),
      getTransaction: jest.fn(async () => fundingTransaction({
        inputs: [{ coinId: '0x' + '99'.repeat(32) }],
      })),
    } as never;

    await expect(assertFactoryFinalizedWithChain(known, committed, undefined, provider, { verify: () => true }))
      .rejects.toThrow(/not part of the factory funding plan/);

    // The same provider serves the honest funding transaction: activation proceeds.
    (provider as unknown as { getTransaction: jest.Mock }).getTransaction = jest.fn(
      async () => fundingTransaction(),
    );
    const activated = await assertFactoryFinalizedWithChain(
      known, committed, undefined, provider, { verify: () => true },
    );
    expect(activated.status).toBe('active');
  });

  it('fails closed when the provider serves bodies but the factory names no funding tx', async () => {
    const provider = {
      getCoin: jest.fn(async () => ({
        coinid: FUNDING_COIN,
        amount: atomsToAmount(200n),
        address: ADDRESS,
        tokenid: '0x00',
        spent: false,
        created: '98',
      })),
      getTip: jest.fn(async () => ({ block: 100, hash: '0x' + '97'.repeat(32) })),
      getTransaction: jest.fn(async () => fundingTransaction()),
    } as never;

    const noTx = base({ fundingTxId: undefined });
    await expect(readFactoryFundingEvidence(provider, noTx)).resolves.toBeNull();
    // ... and a factory whose body IS served reads the provenance through.
    const withTx = await readFactoryFundingEvidence(provider, base());
    expect(withTx?.transaction?.txpowid).toBe(FUNDING_TX);
  });
});
