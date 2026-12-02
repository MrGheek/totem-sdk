import { atomsToAmount } from '@totemsdk/core';
import type { ChannelFactory } from '../types.js';
import {
  assertFactoryFinalized,
  assertFactoryFinalizedWithChain,
  readFactoryFundingEvidence,
} from '../factory.js';

const PKD_A = '0x' + '11'.repeat(32);
const PKD_B = '0x' + '22'.repeat(32);
const SCRIPT = 'RETURN TRUE';
const ADDRESS = '0x' + '33'.repeat(32);

function base(over: Partial<ChannelFactory> = {}): ChannelFactory {
  return {
    factoryId: 'factory-1',
    participants: [
      { partyId: 'alice', publicKeyDigest: PKD_A, addressIndex: 0 },
      { partyId: 'bob', publicKeyDigest: PKD_B, addressIndex: 1 },
    ],
    totalValue: 200n,
    tokenId: '0x00',
    tokenScale: 0,
    allocations: { alice: 120n, bob: 80n },
    virtualChannels: [],
    currentSequence: 1,
    status: 'active',
    stateLog: [
      { sequence: 0, timestamp: 1, event: 'create', allocations: { alice: 120n, bob: 80n }, virtualChannelIds: [] },
      { sequence: 1, timestamp: 2, event: 'accept', allocations: { alice: 120n, bob: 80n }, virtualChannelIds: [] },
    ],
    fundingScript: SCRIPT,
    fundingAddress: ADDRESS,
    fundingTxId: '0xaaa',
    fundingCoinId: '0xbbb',
    pendingSignatures: {},
    ...over,
  } as ChannelFactory;
}

describe('assertFactoryFinalized (OMN-001)', () => {
  it('allows funding references to be filled on an active factory', () => {
    const known = base({ fundingTxId: undefined, fundingCoinId: undefined });
    const incoming = base({ fundingTxId: '0xccc', fundingCoinId: '0xddd' });
    const result = assertFactoryFinalized(known, incoming);
    expect(result.fundingTxId).toBe('0xccc');
    expect(result.fundingCoinId).toBe('0xddd');
  });

  it('rejects a peer that rewrites the active sequence, log, allocations or VC set', () => {
    const known = base();
    expect(() => assertFactoryFinalized(known, base({ currentSequence: 2 })))
      .toThrow(/changes the active sequence/);
    // Allocations and the VC set are part of the terms fingerprint, which is
    // checked before the transition-specific branches.
    expect(() => assertFactoryFinalized(known, base({ allocations: { alice: 0n, bob: 200n } })))
      .toThrow(/changes (factory terms|the active allocations)/);
    expect(() => assertFactoryFinalized(known, base({ virtualChannels: [{ channelId: 'vc-x' } as never] })))
      .toThrow(/changes (factory terms|the active virtual-channel set)/);
    expect(() => assertFactoryFinalized(known, base({
      stateLog: [...known.stateLog, { sequence: 2, timestamp: 3, event: 'dispute', allocations: { alice: 120n, bob: 80n }, virtualChannelIds: [] }],
    }))).toThrow(/changes the active state log/);
  });

  it('rejects pending opening state on an active factory', () => {
    const known = base();
    expect(() => assertFactoryFinalized(known, base({ pendingCommitment: 'ab'.repeat(32) })))
      .toThrow(/pending opening state/);
  });

  it('verifies every signature added to an opening', () => {
    const known = base({
      status: 'opening',
      currentSequence: 0,
      stateLog: [base().stateLog[0]!],
      pendingCommitment: 'ab'.repeat(32),
      pendingSignatures: {},
      fundingTxId: undefined,
      fundingCoinId: undefined,
    });
    expect(() => assertFactoryFinalized(known, {
      ...known,
      pendingSignatures: { alice: new Uint8Array(1088).fill(0x01) },
    })).toThrow(/invalid signature for 'alice'/);

    expect(() => assertFactoryFinalized(known, {
      ...known,
      pendingSignatures: { mallory: new Uint8Array(1088).fill(0x01) },
    })).toThrow(/unknown party 'mallory'/);
  });

  it('rejects removing a signature the host already holds', () => {
    const known = base({
      status: 'opening',
      currentSequence: 0,
      stateLog: [base().stateLog[0]!],
      pendingCommitment: 'ab'.repeat(32),
      pendingSignatures: { alice: new Uint8Array(1088).fill(0x02) },
      fundingTxId: undefined,
      fundingCoinId: undefined,
    });
    expect(() => assertFactoryFinalized(known, { ...known, pendingSignatures: {} }))
      .toThrow(/removes or alters the signature for 'alice'/);
  });
});

// ─── OMN-169: activation requires funding evidence ───────────────────────────

describe('assertFactoryFinalized funding evidence (OMN-169)', () => {
  const FUNDING_COIN = '0x' + '44'.repeat(32);

  function activation() {
    const known = base({
      status: 'opening',
      currentSequence: 0,
      stateLog: [base().stateLog[0]!],
      pendingCommitment: 'ab'.repeat(32),
      // Both opening signatures are present; the verifier override below accepts
      // them, so these tests exercise the funding gate rather than WOTS.
      pendingSignatures: {
        alice: new Uint8Array(1088).fill(0x01),
        bob: new Uint8Array(1088).fill(0x02),
      },
      fundingTxId: undefined,
      fundingCoinId: undefined,
    });
    const committed: ChannelFactory = {
      ...known,
      status: 'active',
      currentSequence: 1,
      pendingCommitment: undefined,
      pendingSignatures: {},
      fundingTxId: '0x' + '55'.repeat(32),
      fundingCoinId: FUNDING_COIN,
      stateLog: [
        ...known.stateLog,
        {
          sequence: 1,
          timestamp: 3,
          event: 'accept',
          allocations: { alice: 120n, bob: 80n },
          virtualChannelIds: [],
        },
      ],
    };
    return { known, committed };
  }

  const evidence = {
    coinId: FUNDING_COIN,
    address: ADDRESS,
    amount: 200n,
    tokenId: '0x00',
    spent: false,
    confirmations: 4,
  };

  it('refuses an unfunded activation when evidence is required', () => {
    const { known, committed } = activation();
    expect(() => assertFactoryFinalized(known, committed, undefined, {
      requireFundingEvidence: true,
      verify: () => true,
    })).toThrow(/without observed funding evidence/);
  });

  it('activates an explicitly in-memory factory (test mode opt-out)', () => {
    const { known, committed } = activation();
    const result = assertFactoryFinalized(known, committed, undefined, {
      requireFundingEvidence: true,
      allowInMemory: true,
      verify: () => true,
    });
    expect(result.status).toBe('active');
    expect(result.fundingCoinId).toBe(FUNDING_COIN);
  });

  it('activates when the funding coin is evidenced', () => {
    const { known, committed } = activation();
    const result = assertFactoryFinalized(known, committed, undefined, {
      fundingEvidence: evidence,
      requireFundingEvidence: true,
      verify: () => true,
    });
    expect(result.status).toBe('active');
    expect(result.fundingTxId).toBe(committed.fundingTxId);
    expect(result.fundingCoinId).toBe(FUNDING_COIN);
  });

  it('rejects evidence for a different coin', () => {
    const { known, committed } = activation();
    expect(() => assertFactoryFinalized(known, committed, undefined, {
      fundingEvidence: { ...evidence, coinId: '0x' + '66'.repeat(32) },
      requireFundingEvidence: true,
      verify: () => true,
    })).toThrow(/not the factory funding coin/);
  });

  it('rejects a coin the factory covenant does not own or match', () => {
    const { known, committed } = activation();
    const check = (over: Partial<typeof evidence>, pattern: RegExp) => {
      expect(() => assertFactoryFinalized(known, committed, undefined, {
        fundingEvidence: { ...evidence, ...over },
        requireFundingEvidence: true,
        verify: () => true,
      })).toThrow(pattern);
    };
    check({ address: '0x' + '77'.repeat(32) }, /not at the factory script address/);
    check({ amount: 199n }, /not the factory total/);
    check({ tokenId: '0x' + '88'.repeat(32) }, /carries token/);
    check({ spent: true }, /already spent/);
    check({ confirmations: 0 }, /0 confirmations; 1 required/);
  });

  it('reads funding evidence from the chain and refuses an unobserved coin', async () => {
    const { known, committed } = activation();
    const missing = {
      getCoin: jest.fn(async () => null),
      getTip: jest.fn(async () => ({ block: 100, hash: '0x' + '99'.repeat(32) })),
    } as never;
    await expect(assertFactoryFinalizedWithChain(known, committed, undefined, missing, { verify: () => true }))
      .rejects.toThrow(/without observed funding evidence/);

    const observed = {
      getCoin: jest.fn(async () => ({
        coinid: FUNDING_COIN,
        amount: atomsToAmount(200n),
        address: ADDRESS,
        tokenid: '0x00',
        spent: false,
        created: '98',
      })),
      getTip: jest.fn(async () => ({ block: 100, hash: '0x' + '99'.repeat(32) })),
    } as never;

    const read = await readFactoryFundingEvidence(observed, committed);
    // R2-FAC-7: depth is the canonical `tip - created` (100 - 98), not
    // `tip - created + 1`.
    expect(read).toMatchObject({ coinId: FUNDING_COIN, amount: 200n, spent: false, confirmations: 2 });

    const result = await assertFactoryFinalizedWithChain(known, committed, undefined, observed, { verify: () => true });
    expect(result.status).toBe('active');
    expect(result.fundingCoinId).toBe(FUNDING_COIN);
  });
});

// ─── R2-FAC-7: the canonical confirmation depth ──────────────────────────────

describe('R2-FAC-7: funding depth uses the canonical `tip - created`', () => {
  const FUNDING_COIN = '0x' + '44'.repeat(32);

  /** An opening whose funding coin the provider below reports at `created`. */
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
      fundingTxId: '0x' + '55'.repeat(32),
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
        { sequence: 1, timestamp: 3, event: 'accept', allocations: { alice: 120n, bob: 80n }, virtualChannelIds: [] },
      ],
    };
    return { known, committed };
  }

  function provider(created: string | number, block = 100) {
    return {
      getCoin: jest.fn(async () => ({
        coinid: FUNDING_COIN,
        amount: atomsToAmount(200n),
        address: ADDRESS,
        tokenid: '0x00',
        spent: false,
        created,
      })),
      getTip: jest.fn(async () => ({ block, hash: '0x' + '99'.repeat(32) })),
    } as never;
  }

  it('reports zero confirmations for a coin mined in the tip block', async () => {
    const { committed } = activation();
    const read = await readFactoryFundingEvidence(provider('100'), committed);
    // `tip - created + 1` reported 1 here: the creation block was counted as a
    // confirmation, so a zero-confirmation coin activated.
    expect(read?.confirmations).toBe(0);
  });

  it('refuses to activate a coin mined in the tip block at minConfirmations 1', async () => {
    const { known, committed } = activation();
    await expect(
      assertFactoryFinalizedWithChain(known, committed, undefined, provider('100'), { verify: () => true }),
    ).rejects.toThrow(/0 confirmations; 1 required/);
  });

  it('activates once the coin is one block deep', async () => {
    const { known, committed } = activation();
    const read = await readFactoryFundingEvidence(provider('99'), committed);
    expect(read?.confirmations).toBe(1);
    const activated = await assertFactoryFinalizedWithChain(
      known, committed, undefined, provider('99'), { verify: () => true },
    );
    expect(activated.status).toBe('active');
  });

  it('treats an unmined coin (created 0) as zero depth, never as fully confirmed', async () => {
    const { committed } = activation();
    const read = await readFactoryFundingEvidence(provider(0), committed);
    expect(read?.confirmations).toBe(0);
  });
});

// ─── R2-FAC-8: the chain-verifying gate cannot be switched off ───────────────

describe('R2-FAC-8: assertFactoryFinalizedWithChain refuses allowInMemory', () => {
  const FUNDING_COIN = '0x' + '44'.repeat(32);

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
      fundingTxId: '0x' + '55'.repeat(32),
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
        { sequence: 1, timestamp: 3, event: 'accept', allocations: { alice: 120n, bob: 80n }, virtualChannelIds: [] },
      ],
    };
    return { known, committed };
  }

  const missingCoin = {
    getCoin: jest.fn(async () => null),
    getTip: jest.fn(async () => ({ block: 100, hash: '0x' + '99'.repeat(32) })),
  } as never;

  it('rejects the option instead of activating on a missing coin', async () => {
    const { known, committed } = activation();
    // A JavaScript caller (or `as any`) can still pass it: the refusal is at
    // runtime, not only in the type.
    await expect(assertFactoryFinalizedWithChain(
      known,
      committed,
      undefined,
      missingCoin,
      { verify: () => true, allowInMemory: true } as never,
    )).rejects.toThrow(/cannot honour allowInMemory/);
  });

  it('still fails closed without the option', async () => {
    const { known, committed } = activation();
    await expect(assertFactoryFinalizedWithChain(
      known, committed, undefined, missingCoin, { verify: () => true },
    )).rejects.toThrow(/without observed funding evidence/);
  });

  it('keeps the explicit in-memory mode on the non-chain variant', () => {
    const { known, committed } = activation();
    const activated = assertFactoryFinalized(known, committed, undefined, {
      allowInMemory: true,
      requireFundingEvidence: true,
      verify: () => true,
    });
    expect(activated.status).toBe('active');
  });
});
