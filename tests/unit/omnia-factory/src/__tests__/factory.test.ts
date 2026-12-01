import { amountToAtoms, atomsToAmount, wotsAddressData } from '@totemsdk/core';
import {
  createFactory as createFactoryStrict,
  createFactoryFromPlan,
  buildFactoryOpening,
  proposeFactoryOpening,
  finalizeFactoryOpening,
  acceptFactory,
  signFactoryOpening,
  reallocate,
  enforceConservation,
  openVirtualChannel,
  closeVirtualChannel,
  closeFactory,
  buildDisputePayload,
  buildFactoryScript,
  buildAndHashFactoryScript,
  factoryBalanceStateVariables,
  factoryEscapeStateVariable,
  factoryPartySetRoot,
  factoryPartyRootStateVariable,
  factoryPartyProof,
  factoryBalanceSetRoot,
  factoryBalanceProof,
  factoryDistributionOutputs,
  buildFactoryDistributionScript,
  buildFactoryPresignedDistributionScript,
  FACTORY_PARTY_ROOT_PORT,
  computeFactoryStateCommitment,
} from '../index';
import type {
  ChannelFactory,
  FactoryParticipant,
  FactoryOpeningPlan,
  WotsLeaseBundle,
  OmniaChannel,
} from '../index';

// OMN-058: production factories (the host) are created with checkpoint
// enforcement, which refuses off-chain allocation changes. These tests exercise
// the virtual-channel mechanics themselves, so they explicitly use the
// non-checkpoint configuration.
const createFactory = (
  participants: Parameters<typeof createFactoryStrict>[0],
  tokenId: Parameters<typeof createFactoryStrict>[1],
  bundle: Parameters<typeof createFactoryStrict>[2],
  provider?: Parameters<typeof createFactoryStrict>[3],
  tokenScale?: Parameters<typeof createFactoryStrict>[4],
  funding?: Parameters<typeof createFactoryStrict>[5],
) => createFactoryStrict(
  participants,
  tokenId,
  bundle,
  provider,
  tokenScale,
  funding,
  { settlement: 'per-party', enforceCheckpoints: false, allowUnenforceableAllocations: true },
);

// ─── Mock builders ────────────────────────────────────────────────────────────

function makeMockLeaseProvider() {
  let counter = 0;
  return {
    reserveKeyUse: jest.fn(async () => ({
      reservationId: `res-${counter++}`,
      indices: { addressIndex: 0, l1: 0, l2: counter - 1 },
      expiresAt: Date.now() + 60_000,
    })),
    commitKeyUse:     jest.fn(async () => {}),
    burnReservation:  jest.fn(async () => {}),
  };
}

function makeMockSigner(pkd: string) {
  return {
    publicKeyDigest: pkd,
    sign: jest.fn(async () => new Uint8Array(64).fill(0x42)),
  };
}

/**
 * A WotsLeaseBundle with a mock leaseProvider, mock signer, and a
 * `verify: () => true` override so tests don't need real WOTS key material.
 */
function makeMockBundle(pkd: string): WotsLeaseBundle {
  return {
    leaseProvider: makeMockLeaseProvider(),
    signer:        makeMockSigner(pkd),
    verify:        () => true,
  };
}

/** Make a pre-populated fail-verify bundle (for error-path tests). */
function makeBadBundle(pkd: string): WotsLeaseBundle {
  return {
    leaseProvider: makeMockLeaseProvider(),
    signer:        makeMockSigner(pkd),
    verify:        () => false,
  };
}

// ─── Test fixtures ────────────────────────────────────────────────────────────

const TOKEN_A = '0x00';

const ALICE: FactoryParticipant = {
  partyId:            'alice',
  publicKeyDigest:    '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  addressIndex:       0,
  contributionAmount: 1000n,
  settlementAddress:  '0x' + 'a1'.repeat(32),
};
const BOB: FactoryParticipant = {
  partyId:            'bob',
  publicKeyDigest:    '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  addressIndex:       1,
  contributionAmount: 500n,
  settlementAddress:  '0x' + 'b2'.repeat(32),
};
const CAROL: FactoryParticipant = {
  partyId:            'carol',
  publicKeyDigest:    '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
  addressIndex:       2,
  contributionAmount: 500n,
  settlementAddress:  '0x' + 'c3'.repeat(32),
};

// One bundle per participant.
const ALICE_BUNDLE = makeMockBundle(ALICE.publicKeyDigest);
const BOB_BUNDLE   = makeMockBundle(BOB.publicKeyDigest);
const CAROL_BUNDLE = makeMockBundle(CAROL.publicKeyDigest);

const BUNDLES3: Record<string, WotsLeaseBundle> = {
  alice: ALICE_BUNDLE,
  bob:   BOB_BUNDLE,
  carol: CAROL_BUNDLE,
};
const BUNDLES2: Record<string, WotsLeaseBundle> = {
  alice: ALICE_BUNDLE,
  bob:   BOB_BUNDLE,
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Create and fully activate a factory.
 * Proposer = first participant; all others call `acceptFactory`.
 */
async function makeActiveFactory(participants: FactoryParticipant[]): Promise<ChannelFactory> {
  const bundles: Record<string, WotsLeaseBundle> = {};
  for (const p of participants) {
    bundles[p.partyId] = makeMockBundle(p.publicKeyDigest);
  }
  const proposer = participants[0];
  let f = await createFactory(participants, TOKEN_A, bundles[proposer.partyId]);
  for (const p of participants.slice(1)) {
    // R2-FAC-1: an acceptor must declare the payout address it controls.
    f = await acceptFactory(f, bundles[p.partyId], { settlementAddress: p.settlementAddress });
  }
  return f;
}

/** Assert balance conservation at every step. */
function checkConservation(factory: ChannelFactory): void {
  const allocSum = Object.values(factory.allocations).reduce((a, b) => a + b, 0n);
  const vcSum    = factory.virtualChannels.reduce((acc, vc) => acc + vc.totalValue, 0n);
  expect(allocSum + vcSum).toBe(factory.totalValue);
}

/**
 * Create and fully activate a factory for a coloured token with the given scale.
 */
async function makeActiveFactoryColoured(participants: FactoryParticipant[], tokenScale: number): Promise<ChannelFactory> {
  const bundles: Record<string, WotsLeaseBundle> = {};
  for (const p of participants) {
    bundles[p.partyId] = makeMockBundle(p.publicKeyDigest);
  }
  const proposer = participants[0];
  let f = await createFactory(participants, TOKEN_A, bundles[proposer.partyId], undefined, tokenScale);
  for (const p of participants.slice(1)) {
    f = await acceptFactory(f, bundles[p.partyId], { settlementAddress: p.settlementAddress });
  }
  return f;
}

/** Attach a dummy fundingCoinId to a factory (needed by closeFactory). */
function withFundingCoinId(factory: ChannelFactory, coinId = '0x' + 'ab'.repeat(32)): ChannelFactory {
  return { ...factory, fundingCoinId: coinId };
}

// ─── 1. Factory script ────────────────────────────────────────────────────────

describe('buildFactoryScript', () => {
  test('generates N-of-N MULTISIG script for 2 parties', () => {
    const script = buildFactoryScript([ALICE, BOB]);
    expect(script).toContain('MULTISIG(2');
    expect(script).toContain('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
    expect(script).toContain('BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB');
    expect(script).toContain('LET settlement=STATE(100)');
  });

  test('generates N-of-N MULTISIG script for 3 parties', () => {
    const script = buildFactoryScript([ALICE, BOB, CAROL]);
    expect(script).toContain('MULTISIG(3');
    expect(script).toContain('CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC');
  });

  test('adds a per-party unilateral escape after the absolute escape block (RFC-039)', () => {
    const script = buildFactoryScript([ALICE, BOB]);
    expect(script).toContain('ASSERT SAMESTATE(103 103)');
    expect(script).toContain('IF @BLOCK GT PREVSTATE(103) THEN');
    expect(script).toContain('LET share=PREVSTATE(128)');
    expect(script).toContain('LET share=PREVSTATE(129)');
    expect(script).toContain('ASSERT VERIFYOUT(0');
    expect(script).toContain('ASSERT STATE(128) EQ 0');
    expect(script).toContain('ASSERT STATE(129) EQ PREVSTATE(129)');
    // Whole-share guard: a terminal exit has no successor state, so it is
    // handled before the state-continuity assertions.
    expect(script).toContain('IF @AMOUNT EQ share THEN');
    expect(script).toContain('ASSERT @TOTOUT EQ 1');
    expect(script).toContain('RETURN VERIFYOUT(1 @ADDRESS @AMOUNT - share @TOKENID TRUE)');
    expect(script).toContain('ASSERT STATE(128) EQ 0');
  });

  test('seeds per-party allocation + escape-block state', () => {
    const fractional = factoryBalanceStateVariables([
      { ...ALICE, contributionAmount: amountToAtoms('0.2') },
    ]);
    expect(fractional[0]).toMatchObject({
      port: 128,
      value: amountToAtoms('0.2'),
      scale: 44,
    });

    expect(factoryBalanceStateVariables([ALICE, BOB])).toEqual([
      { port: 128, value: 1000n, type: 'number', scale: 44 },
      { port: 129, value: 500n, type: 'number', scale: 44 },
    ]);
    expect(factoryEscapeStateVariable(5000)).toEqual({ port: 103, value: 5000n, type: 'number' });
    expect(() => factoryEscapeStateVariable(-1)).toThrow(/escapeBlock/);
  });

  test('throws with fewer than 2 participants', () => {
    expect(() => buildFactoryScript([ALICE])).toThrow(/2 participants/);
  });

  test('buildAndHashFactoryScript returns non-empty script and address', () => {
    const { script, address } = buildAndHashFactoryScript([ALICE, BOB]);
    expect(script.length).toBeGreaterThan(0);
    expect(address.length).toBeGreaterThan(0);
  });
});

// ─── 2. State commitment ──────────────────────────────────────────────────────

describe('computeFactoryStateCommitment', () => {
  test('returns 32 bytes', () => {
    expect(computeFactoryStateCommitment('fid', 1, { alice: 1000n }, []).length).toBe(32);
  });

  test('is deterministic regardless of key order', () => {
    const c1 = computeFactoryStateCommitment('fid', 1, { alice: 1000n, bob: 500n }, ['vc-1']);
    const c2 = computeFactoryStateCommitment('fid', 1, { bob: 500n, alice: 1000n }, ['vc-1']);
    expect(Buffer.from(c1).toString('hex')).toBe(Buffer.from(c2).toString('hex'));
  });

  test('differs for different allocations', () => {
    const c1 = computeFactoryStateCommitment('fid', 1, { alice: 1000n }, []);
    const c2 = computeFactoryStateCommitment('fid', 1, { alice: 999n }, []);
    expect(Buffer.from(c1).toString('hex')).not.toBe(Buffer.from(c2).toString('hex'));
  });

  test('differs for different sequences', () => {
    const c1 = computeFactoryStateCommitment('fid', 1, { alice: 1000n }, []);
    const c2 = computeFactoryStateCommitment('fid', 2, { alice: 1000n }, []);
    expect(Buffer.from(c1).toString('hex')).not.toBe(Buffer.from(c2).toString('hex'));
  });
});

// ─── 3. createFactory ─────────────────────────────────────────────────────────

describe('createFactory', () => {
  test('initialises allocations from contributionAmounts', async () => {
    const f = await createFactory([ALICE, BOB, CAROL], TOKEN_A, ALICE_BUNDLE);
    expect(f.allocations).toEqual({ alice: 1000n, bob: 500n, carol: 500n });
    expect(f.totalValue).toBe(2000n);
  });

  test('status is opening', async () => {
    const f = await createFactory([ALICE, BOB], TOKEN_A, ALICE_BUNDLE);
    expect(f.status).toBe('opening');
  });

  test('proposer signature stored in pendingSignatures', async () => {
    const f = await createFactory([ALICE, BOB], TOKEN_A, ALICE_BUNDLE);
    expect(f.pendingSignatures['alice']).toBeInstanceOf(Uint8Array);
    expect(f.pendingSignatures['bob']).toBeUndefined();
  });

  test('pendingCommitment is set', async () => {
    const f = await createFactory([ALICE, BOB], TOKEN_A, ALICE_BUNDLE);
    expect(typeof f.pendingCommitment).toBe('string');
    expect((f.pendingCommitment ?? '').length).toBeGreaterThan(0);
  });

  test('stateLog has create entry', async () => {
    const f = await createFactory([ALICE, BOB], TOKEN_A, ALICE_BUNDLE);
    expect(f.stateLog[0].event).toBe('create');
  });

  test('fundingTxId is undefined when no chainProvider given', async () => {
    const f = await createFactory([ALICE, BOB], TOKEN_A, ALICE_BUNDLE);
    expect(f.fundingTxId).toBeUndefined();
    expect(f.fundingCoinId).toBeUndefined();
  });

  test('leaseProvider.reserveKeyUse + commitKeyUse called for proposer', async () => {
    const bundle = makeMockBundle(ALICE.publicKeyDigest);
    await createFactory([ALICE, BOB], TOKEN_A, bundle);
    expect(bundle.leaseProvider.reserveKeyUse).toHaveBeenCalledTimes(1);
    expect(bundle.leaseProvider.commitKeyUse).toHaveBeenCalledTimes(1);
  });

  test('throws when fewer than 2 participants', async () => {
    await expect(createFactory([ALICE], TOKEN_A, ALICE_BUNDLE)).rejects.toThrow(/2 participants/);
  });

  test('throws when signer publicKeyDigest not in participants', async () => {
    const strangerBundle = makeMockBundle('0xdeadbeefdeadbeef');
    await expect(
      createFactory([ALICE, BOB], TOKEN_A, strangerBundle),
    ).rejects.toThrow(/does not match/);
  });

  test('conservation holds after creation', async () => {
    checkConservation(await createFactory([ALICE, BOB, CAROL], TOKEN_A, ALICE_BUNDLE));
  });

  test('accepts a coloured token with tokenScale > 0', async () => {
    const f = await createFactory([ALICE, BOB], TOKEN_A, ALICE_BUNDLE, undefined, 4);
    expect(f.tokenScale).toBe(4);
    expect(f.tokenId).toBe(TOKEN_A);
    checkConservation(f);
  });

  test('defaults tokenScale to 0 for native Minima', async () => {
    const f = await createFactory([ALICE, BOB], TOKEN_A, ALICE_BUNDLE);
    expect(f.tokenScale).toBe(0);
  });

  test('different tokenScale produces a distinct factoryId', async () => {
    const f0 = await createFactory([ALICE, BOB], TOKEN_A, ALICE_BUNDLE);
    const f4 = await createFactory([ALICE, BOB], TOKEN_A, ALICE_BUNDLE, undefined, 4);
    expect(f0.factoryId).not.toBe(f4.factoryId);
  });
});

// ─── 4. acceptFactory ─────────────────────────────────────────────────────────

describe('acceptFactory', () => {
  test('partial accept does not change status', async () => {
    const f = await createFactory([ALICE, BOB, CAROL], TOKEN_A, ALICE_BUNDLE);
    const f2 = await acceptFactory(f, BOB_BUNDLE, { settlementAddress: BOB.settlementAddress });
    expect(f2.status).toBe('opening');
    expect(f2.pendingSignatures['bob']).toBeInstanceOf(Uint8Array);
  });

  test('all N parties → factory becomes active (2-party)', async () => {
    const f = await createFactory([ALICE, BOB], TOKEN_A, ALICE_BUNDLE);
    const f2 = await acceptFactory(f, BOB_BUNDLE, { settlementAddress: BOB.settlementAddress });
    expect(f2.status).toBe('active');
    expect(f2.currentSequence).toBe(1);
    expect(f2.pendingCommitment).toBeUndefined();
    expect(Object.keys(f2.pendingSignatures)).toHaveLength(0);
  });

  test('all N parties → factory becomes active (3-party)', async () => {
    const f = await makeActiveFactory([ALICE, BOB, CAROL]);
    expect(f.status).toBe('active');
    expect(f.currentSequence).toBe(1);
  });

  test('stateLog has accept entry after all parties sign', async () => {
    const f = await makeActiveFactory([ALICE, BOB]);
    expect(f.stateLog[1].event).toBe('accept');
  });

  test('leaseProvider called for each acceptFactory party', async () => {
    const f  = await createFactory([ALICE, BOB], TOKEN_A, ALICE_BUNDLE);
    const bobBundle = makeMockBundle(BOB.publicKeyDigest);
    await acceptFactory(f, bobBundle, { settlementAddress: BOB.settlementAddress });
    expect(bobBundle.leaseProvider.reserveKeyUse).toHaveBeenCalledTimes(1);
    expect(bobBundle.leaseProvider.commitKeyUse).toHaveBeenCalledTimes(1);
  });

  test('throws when factory is not in opening status', async () => {
    const f = await makeActiveFactory([ALICE, BOB]);
    await expect(acceptFactory(f, BOB_BUNDLE)).rejects.toThrow(/opening/);
  });

  test('throws when signer not in participants', async () => {
    const f = await createFactory([ALICE, BOB], TOKEN_A, ALICE_BUNDLE);
    const strangerBundle = makeMockBundle('0xdeadbeef');
    await expect(acceptFactory(f, strangerBundle)).rejects.toThrow(/does not match/);
  });

  test('throws when party already signed', async () => {
    const f = await createFactory([ALICE, BOB], TOKEN_A, ALICE_BUNDLE);
    await expect(acceptFactory(f, ALICE_BUNDLE)).rejects.toThrow(/already co-signed/);
  });

  test('burnReservation called when verification fails', async () => {
    const f      = await createFactory([ALICE, BOB], TOKEN_A, ALICE_BUNDLE);
    const badBob = makeBadBundle(BOB.publicKeyDigest);
    await expect(acceptFactory(f, badBob, { settlementAddress: BOB.settlementAddress }))
      .rejects.toThrow(/verification failed/);
    expect(badBob.leaseProvider.burnReservation).toHaveBeenCalled();
  });

  test('conservation holds after activation', async () => {
    checkConservation(await makeActiveFactory([ALICE, BOB, CAROL]));
  });

  // R2-FAC-1: the covenant pays each participant to the address in its own
  // entry, and the proposer writes every entry. Membership of the party set is
  // not authority over the payout.
  test('refuses a proposal that points the local payout elsewhere (R2-FAC-1)', async () => {
    const malicious: FactoryParticipant[] = [
      ALICE,
      { ...BOB, settlementAddress: ALICE.settlementAddress },
      CAROL,
    ];
    const f = await createFactory(malicious, TOKEN_A, ALICE_BUNDLE);
    const bundle = makeMockBundle(BOB.publicKeyDigest);

    await expect(acceptFactory(f, bundle, { settlementAddress: BOB.settlementAddress }))
      .rejects.toThrow(/payout the local key cannot spend/);
    // Refused before any one-time key was reserved.
    expect(bundle.leaseProvider.reserveKeyUse).not.toHaveBeenCalled();
  });

  test('refuses an undeclared custom payout for the local participant (R2-FAC-1)', async () => {
    const f = await createFactory([ALICE, BOB], TOKEN_A, ALICE_BUNDLE);
    // BOB's entry carries a custom address, but the caller declares none: the
    // signer cannot tell it is controlled, so it fails closed.
    await expect(acceptFactory(f, BOB_BUNDLE))
      .rejects.toThrow(/payout the local key cannot spend/);
  });

  test('accepts a payout derived from the local key (R2-FAC-1)', async () => {
    const derivedBob: FactoryParticipant = {
      partyId: 'bob',
      publicKeyDigest: BOB.publicKeyDigest,
      addressIndex: 1,
      contributionAmount: 500n,
    };
    const f = await createFactory([ALICE, derivedBob], TOKEN_A, ALICE_BUNDLE);
    const accepted = await acceptFactory(f, BOB_BUNDLE);
    expect(accepted.status).toBe('active');
  });

  test('signFactoryOpening applies the same payout rule (R2-FAC-1)', async () => {
    const malicious: FactoryParticipant[] = [
      ALICE,
      { ...BOB, settlementAddress: ALICE.settlementAddress },
    ];
    const f = await createFactory(malicious, TOKEN_A, ALICE_BUNDLE);
    await expect(signFactoryOpening(f, BOB_BUNDLE, { settlementAddress: BOB.settlementAddress }))
      .rejects.toThrow(/payout the local key cannot spend/);
  });
});

// ─── 5. reallocate ────────────────────────────────────────────────────────────

describe('reallocate', () => {
  test('updates allocations atomically', async () => {
    const f = await makeActiveFactory([ALICE, BOB]);
    const f2 = await reallocate(f, 'alice', 'bob', 200n, BUNDLES2);
    expect(f2.allocations).toEqual({ alice: 800n, bob: 700n });
    expect(f2.currentSequence).toBe(2);
    checkConservation(f2);
  });

  test('stateLog has reallocate entry', async () => {
    const f  = await makeActiveFactory([ALICE, BOB]);
    const f2 = await reallocate(f, 'alice', 'bob', 100n, BUNDLES2);
    expect(f2.stateLog.at(-1)?.event).toBe('reallocate');
  });

  test('leaseProvider called for each participant', async () => {
    const lp1 = makeMockLeaseProvider();
    const lp2 = makeMockLeaseProvider();
    const bundles: Record<string, WotsLeaseBundle> = {
      alice: { leaseProvider: lp1, signer: makeMockSigner(ALICE.publicKeyDigest), verify: () => true },
      bob:   { leaseProvider: lp2, signer: makeMockSigner(BOB.publicKeyDigest),   verify: () => true },
    };
    const f = await makeActiveFactory([ALICE, BOB]);
    await reallocate(f, 'alice', 'bob', 100n, bundles);
    expect(lp1.reserveKeyUse).toHaveBeenCalledTimes(1);
    expect(lp2.reserveKeyUse).toHaveBeenCalledTimes(1);
  });

  test('throws when from party has insufficient allocation', async () => {
    const f = await makeActiveFactory([ALICE, BOB]);
    await expect(reallocate(f, 'bob', 'alice', 1000n, BUNDLES2)).rejects.toThrow(/Insufficient/);
  });

  test('throws when factory is not active', async () => {
    const f = await createFactory([ALICE, BOB], TOKEN_A, ALICE_BUNDLE);
    await expect(reallocate(f, 'alice', 'bob', 100n, BUNDLES2)).rejects.toThrow(/active/);
  });

  test('throws when to party is not a participant', async () => {
    const f = await makeActiveFactory([ALICE, BOB]);
    await expect(reallocate(f, 'alice', 'dave', 100n, BUNDLES2)).rejects.toThrow(/not a registered/);
  });

  test('throws when amount is zero', async () => {
    const f = await makeActiveFactory([ALICE, BOB]);
    await expect(reallocate(f, 'alice', 'bob', 0n, BUNDLES2)).rejects.toThrow(/positive/);
  });

  test('throws when a leaseProvider bundle is missing', async () => {
    const f = await makeActiveFactory([ALICE, BOB, CAROL]);
    const partial = { alice: ALICE_BUNDLE, bob: BOB_BUNDLE }; // carol missing
    await expect(reallocate(f, 'alice', 'bob', 100n, partial)).rejects.toThrow(/Missing/);
  });
});

// ─── 6. openVirtualChannel ────────────────────────────────────────────────────

describe('openVirtualChannel', () => {
  test('deducts from participant allocations', async () => {
    const f = await makeActiveFactory([ALICE, BOB, CAROL]);
    const { factory: f2 } = await openVirtualChannel(
      f, ['alice', 'bob'], { alice: 200n, bob: 100n }, BUNDLES3,
    );
    expect(f2.allocations.alice).toBe(800n);
    expect(f2.allocations.bob).toBe(400n);
    expect(f2.allocations.carol).toBe(500n);
  });

  test('increments currentSequence', async () => {
    const f = await makeActiveFactory([ALICE, BOB, CAROL]);
    const seq = f.currentSequence;
    const { factory: f2 } = await openVirtualChannel(
      f, ['alice', 'bob'], { alice: 100n, bob: 50n }, BUNDLES3,
    );
    expect(f2.currentSequence).toBe(seq + 1);
  });

  test('conservation holds after opening', async () => {
    const f = await makeActiveFactory([ALICE, BOB, CAROL]);
    const { factory: f2 } = await openVirtualChannel(
      f, ['alice', 'bob'], { alice: 200n, bob: 100n }, BUNDLES3,
    );
    checkConservation(f2);
  });

  test('returned channel has correct fields', async () => {
    const f = await makeActiveFactory([ALICE, BOB, CAROL]);
    const { channel } = await openVirtualChannel(
      f, ['alice', 'bob'], { alice: 200n, bob: 100n }, BUNDLES3,
    );
    expect(channel.channelType).toBe('virtual');
    expect(channel.factoryRef).toBe(f.factoryId);
    expect(channel.tokenId).toBe(TOKEN_A);
    expect(channel.totalValue).toBe(300n);
    expect(channel.balances.alice).toBe(200n);
    expect(channel.balances.bob).toBe(100n);
    expect(channel.status).toBe('active');
  });

  test('virtual channel inherits factory tokenScale', async () => {
    const f = await makeActiveFactoryColoured([ALICE, BOB, CAROL], 4);
    const { channel } = await openVirtualChannel(
      f, ['alice', 'bob'], { alice: 200n, bob: 100n }, BUNDLES3,
    );
    expect(channel.tokenScale).toBe(4);
    expect(channel.tokenId).toBe(TOKEN_A);
  });

  test('channel appears in factory.virtualChannels', async () => {
    const f = await makeActiveFactory([ALICE, BOB, CAROL]);
    const { factory: f2, channel } = await openVirtualChannel(
      f, ['alice', 'bob'], { alice: 200n, bob: 100n }, BUNDLES3,
    );
    expect(f2.virtualChannels).toHaveLength(1);
    expect(f2.virtualChannels[0].channelId).toBe(channel.channelId);
  });

  test('two VCs can be opened simultaneously', async () => {
    const f = await makeActiveFactory([ALICE, BOB, CAROL]);
    const { factory: f2 } = await openVirtualChannel(
      f, ['alice', 'bob'], { alice: 200n, bob: 100n }, BUNDLES3,
    );
    const { factory: f3 } = await openVirtualChannel(
      f2, ['bob', 'carol'], { bob: 100n, carol: 100n }, BUNDLES3,
    );
    expect(f3.virtualChannels).toHaveLength(2);
    checkConservation(f3);
  });

  test('all N party bundles are invoked (verify-on-sign gate)', async () => {
    const verifyCalls: string[] = [];
    const spyBundles: Record<string, WotsLeaseBundle> = {
      alice: { leaseProvider: makeMockLeaseProvider(), signer: makeMockSigner(ALICE.publicKeyDigest), verify: (_, __, pkd) => { verifyCalls.push(pkd); return true; } },
      bob:   { leaseProvider: makeMockLeaseProvider(), signer: makeMockSigner(BOB.publicKeyDigest),   verify: (_, __, pkd) => { verifyCalls.push(pkd); return true; } },
      carol: { leaseProvider: makeMockLeaseProvider(), signer: makeMockSigner(CAROL.publicKeyDigest), verify: (_, __, pkd) => { verifyCalls.push(pkd); return true; } },
    };
    const f = await makeActiveFactory([ALICE, BOB, CAROL]);
    await openVirtualChannel(f, ['alice', 'bob'], { alice: 100n, bob: 50n }, spyBundles);
    // Each party is verified (at sign time and again at assemble); all N must appear.
    expect(new Set(verifyCalls)).toEqual(new Set([ALICE.publicKeyDigest, BOB.publicKeyDigest, CAROL.publicKeyDigest]));
  });

  test('throws when party has insufficient allocation', async () => {
    const f = await makeActiveFactory([ALICE, BOB, CAROL]);
    await expect(openVirtualChannel(f, ['bob', 'carol'], { bob: 600n, carol: 100n }, BUNDLES3))
      .rejects.toThrow(/insufficient/i);
  });

  test('throws when factory is not active', async () => {
    const f = await createFactory([ALICE, BOB], TOKEN_A, ALICE_BUNDLE);
    await expect(openVirtualChannel(f, ['alice', 'bob'], { alice: 100n, bob: 50n }, BUNDLES2))
      .rejects.toThrow(/active/);
  });

  test('throws when a leaseProvider bundle is missing', async () => {
    const f = await makeActiveFactory([ALICE, BOB, CAROL]);
    const partial = { alice: ALICE_BUNDLE, bob: BOB_BUNDLE }; // carol missing
    await expect(openVirtualChannel(f, ['alice', 'bob'], { alice: 100n, bob: 50n }, partial))
      .rejects.toThrow(/Missing/);
  });

  test('throws when verification fails for any party', async () => {
    const f = await makeActiveFactory([ALICE, BOB, CAROL]);
    const badBundles: Record<string, WotsLeaseBundle> = {
      alice: makeBadBundle(ALICE.publicKeyDigest),
      bob:   makeBadBundle(BOB.publicKeyDigest),
      carol: makeBadBundle(CAROL.publicKeyDigest),
    };
    await expect(openVirtualChannel(f, ['alice', 'bob'], { alice: 100n, bob: 50n }, badBundles))
      .rejects.toThrow(/verification failed/);
  });

  test('custom channelId is respected', async () => {
    const f = await makeActiveFactory([ALICE, BOB]);
    const { channel } = await openVirtualChannel(
      f, ['alice', 'bob'], { alice: 100n, bob: 50n }, BUNDLES2, 'my-vc-id',
    );
    expect(channel.channelId).toBe('my-vc-id');
  });
});

// ─── 7. closeVirtualChannel ───────────────────────────────────────────────────

describe('closeVirtualChannel', () => {
  async function openVC(factory: ChannelFactory) {
    return openVirtualChannel(factory, ['alice', 'bob'], { alice: 200n, bob: 100n }, BUNDLES3);
  }

  test('uses latestState.balances as final allocations when set', async () => {
    const f = await makeActiveFactory([ALICE, BOB, CAROL]);
    const { factory: f2, channel } = await openVC(f);
    const channelWithState: OmniaChannel = {
      ...channel,
      latestState: { sequence: 1, balances: { alice: 250n, bob: 50n }, pendingHTLCs: [], signatures: {}, signingIndices: {} } as any,
    };
    const f3 = await closeVirtualChannel(f2, channelWithState, BUNDLES3);
    expect(f3.allocations.alice).toBe(1050n);  // 800 + 250
    expect(f3.allocations.bob).toBe(450n);     // 400 + 50
  });

  test('uses initial balances when latestState is null', async () => {
    const f = await makeActiveFactory([ALICE, BOB, CAROL]);
    const { factory: f2, channel } = await openVC(f);
    // channel.latestState is null by default
    const f3 = await closeVirtualChannel(f2, channel, BUNDLES3);
    expect(f3.allocations.alice).toBe(1000n);  // 800 + 200 (initial)
    expect(f3.allocations.bob).toBe(500n);     // 400 + 100 (initial)
  });

  test('increments currentSequence', async () => {
    const f = await makeActiveFactory([ALICE, BOB, CAROL]);
    const { factory: f2, channel } = await openVC(f);
    const seqBefore = f2.currentSequence;
    const f3 = await closeVirtualChannel(f2, channel, BUNDLES3);
    expect(f3.currentSequence).toBe(seqBefore + 1);
  });

  test('removes channel from virtualChannels', async () => {
    const f = await makeActiveFactory([ALICE, BOB, CAROL]);
    const { factory: f2, channel } = await openVC(f);
    const f3 = await closeVirtualChannel(f2, channel, BUNDLES3);
    expect(f3.virtualChannels).toHaveLength(0);
  });

  test('conservation holds after closing', async () => {
    const f = await makeActiveFactory([ALICE, BOB, CAROL]);
    const { factory: f2, channel } = await openVC(f);
    checkConservation(await closeVirtualChannel(f2, channel, BUNDLES3));
  });

  test('all N party bundles are invoked', async () => {
    const verifyCalls: string[] = [];
    const spyBundles: Record<string, WotsLeaseBundle> = {
      alice: { leaseProvider: makeMockLeaseProvider(), signer: makeMockSigner(ALICE.publicKeyDigest), verify: (_, __, pkd) => { verifyCalls.push(pkd); return true; } },
      bob:   { leaseProvider: makeMockLeaseProvider(), signer: makeMockSigner(BOB.publicKeyDigest),   verify: (_, __, pkd) => { verifyCalls.push(pkd); return true; } },
      carol: { leaseProvider: makeMockLeaseProvider(), signer: makeMockSigner(CAROL.publicKeyDigest), verify: (_, __, pkd) => { verifyCalls.push(pkd); return true; } },
    };
    const f = await makeActiveFactory([ALICE, BOB, CAROL]);
    const { factory: f2, channel } = await openVC(f);
    await closeVirtualChannel(f2, channel, spyBundles);
    expect(verifyCalls).toHaveLength(3);
  });

  test('throws when channelId not found', async () => {
    const f = await makeActiveFactory([ALICE, BOB]);
    const phantom: OmniaChannel = { channelId: 'nonexistent' } as any;
    await expect(closeVirtualChannel(f, phantom, BUNDLES2)).rejects.toThrow(/not found/);
  });

  test('throws when a leaseProvider bundle is missing', async () => {
    const f = await makeActiveFactory([ALICE, BOB, CAROL]);
    const { factory: f2, channel } = await openVC(f);
    const partial = { alice: ALICE_BUNDLE, bob: BOB_BUNDLE }; // carol missing
    await expect(closeVirtualChannel(f2, channel, partial)).rejects.toThrow(/Missing/);
  });
});

// ─── 8. Full 3-party lifecycle ────────────────────────────────────────────────

describe('3-party factory lifecycle', () => {
  test('create → activate → open 2 VCs → close VCs → close factory', async () => {
    // Activate
    const f0 = await makeActiveFactory([ALICE, BOB, CAROL]);
    checkConservation(f0);

    // Open two VCs (all 3 parties sign each open)
    const { factory: f1, channel: vc1 } = await openVirtualChannel(
      f0, ['alice', 'bob'], { alice: 200n, bob: 100n }, BUNDLES3,
    );
    const { factory: f2, channel: vc2 } = await openVirtualChannel(
      f1, ['bob', 'carol'], { bob: 100n, carol: 100n }, BUNDLES3,
    );
    expect(f2.virtualChannels).toHaveLength(2);
    checkConservation(f2);
    expect(f2.allocations.alice).toBe(800n);
    expect(f2.allocations.bob).toBe(300n);
    expect(f2.allocations.carol).toBe(400n);
    expect(f2.currentSequence).toBe(f0.currentSequence + 2);

    // Close VC1 with net transfer alice→bob
    const vc1Final: OmniaChannel = {
      ...vc1,
      latestState: { sequence: 1, balances: { alice: 150n, bob: 150n }, pendingHTLCs: [], signatures: {}, signingIndices: {} } as any,
    };
    const f3 = await closeVirtualChannel(f2, vc1Final, BUNDLES3);

    // Close VC2 with net transfer bob→carol
    const vc2Final: OmniaChannel = {
      ...vc2,
      latestState: { sequence: 1, balances: { bob: 70n, carol: 130n }, pendingHTLCs: [], signatures: {}, signingIndices: {} } as any,
    };
    const f4 = await closeVirtualChannel(f3, vc2Final, BUNDLES3);
    expect(f4.virtualChannels).toHaveLength(0);
    checkConservation(f4);

    // Verify final allocations
    expect(f4.allocations.alice).toBe(950n);  // 800 + 150
    expect(f4.allocations.bob).toBe(520n);    // 300 + 150 + 70
    expect(f4.allocations.carol).toBe(530n);  // 400 + 130
    expect(f4.allocations.alice + f4.allocations.bob + f4.allocations.carol).toBe(2000n);
    expect(f4.currentSequence).toBe(f0.currentSequence + 4);

    // Cooperative close
    const settlement = await closeFactory(withFundingCoinId(f4), BUNDLES3);
    expect(settlement.factoryId).toBe(f4.factoryId);
    expect(settlement.settlementTxHex.length).toBeGreaterThan(0);
    expect(settlement.finalAllocations).toEqual(f4.allocations);
  });

  test('sequence is monotonically increasing across all state transitions', async () => {
    const f0 = await makeActiveFactory([ALICE, BOB, CAROL]); // seq=1
    expect(f0.currentSequence).toBe(1);

    const { factory: f1 } = await openVirtualChannel(
      f0, ['alice', 'bob'], { alice: 100n, bob: 50n }, BUNDLES3,
    );
    expect(f1.currentSequence).toBe(2);

    const f2 = await reallocate(f1, 'carol', 'alice', 100n, BUNDLES3);
    expect(f2.currentSequence).toBe(3);

    const f3 = await closeVirtualChannel(f2, f1.virtualChannels[0], BUNDLES3);
    expect(f3.currentSequence).toBe(4);
  });

  test('conservation is maintained across all operations', async () => {
    const f0 = await makeActiveFactory([ALICE, BOB, CAROL]);
    checkConservation(f0);

    const { factory: f1, channel: vc } = await openVirtualChannel(
      f0, ['alice', 'carol'], { alice: 500n, carol: 200n }, BUNDLES3,
    );
    checkConservation(f1);

    const f2 = await reallocate(f1, 'bob', 'carol', 100n, BUNDLES3);
    checkConservation(f2);

    const vcWithFinal: OmniaChannel = {
      ...vc,
      latestState: { sequence: 1, balances: { alice: 400n, carol: 300n }, pendingHTLCs: [], signatures: {}, signingIndices: {} } as any,
    };
    const f3 = await closeVirtualChannel(f2, vcWithFinal, BUNDLES3);
    checkConservation(f3);
  });
});

// ─── 9. closeFactory ─────────────────────────────────────────────────────────

describe('closeFactory', () => {
  test('returns correct settlement payload', async () => {
    const f = withFundingCoinId(await makeActiveFactory([ALICE, BOB]));
    const s = await closeFactory(f, BUNDLES2);
    expect(s.factoryId).toBe(f.factoryId);
    expect(s.finalAllocations).toEqual({ alice: 1000n, bob: 500n });
    expect(s.settlementTxHex.length).toBeGreaterThan(0);
  });

  test('settlementTxHex is a non-empty string (serializeTxDraft output)', async () => {
    const f = withFundingCoinId(await makeActiveFactory([ALICE, BOB]));
    const s = await closeFactory(f, BUNDLES2);
    expect(typeof s.settlementTxHex).toBe('string');
  });

  test('no txpowId when chainProvider omitted', async () => {
    const f = withFundingCoinId(await makeActiveFactory([ALICE, BOB]));
    expect((await closeFactory(f, BUNDLES2)).txpowId).toBeUndefined();
  });

  test('all N party settlement signers are invoked', async () => {
    const verifyCalls: string[] = [];
    const spyBundles: Record<string, WotsLeaseBundle> = {
      alice: { leaseProvider: makeMockLeaseProvider(), signer: makeMockSigner(ALICE.publicKeyDigest), verify: (_, __, pkd) => { verifyCalls.push(pkd); return true; } },
      bob:   { leaseProvider: makeMockLeaseProvider(), signer: makeMockSigner(BOB.publicKeyDigest),   verify: (_, __, pkd) => { verifyCalls.push(pkd); return true; } },
    };
    const f = withFundingCoinId(await makeActiveFactory([ALICE, BOB]));
    await closeFactory(f, spyBundles);
    // Each party is verified (at sign time and again at assemble); both must appear.
    expect(new Set(verifyCalls)).toEqual(new Set([ALICE.publicKeyDigest, BOB.publicKeyDigest]));
  });

  test('throws when settlement signature verification fails', async () => {
    const f = withFundingCoinId(await makeActiveFactory([ALICE, BOB]));
    const badBundles: Record<string, WotsLeaseBundle> = {
      alice: makeBadBundle(ALICE.publicKeyDigest),
      bob:   makeBadBundle(BOB.publicKeyDigest),
    };
    await expect(closeFactory(f, badBundles)).rejects.toThrow(/verification failed/);
  });

  test('throws (fail-fast) when fundingCoinId is absent', async () => {
    const f = await makeActiveFactory([ALICE, BOB]);
    // fundingCoinId is undefined by default (no chainProvider in test)
    await expect(closeFactory(f, BUNDLES2)).rejects.toThrow(/fundingCoinId/);
  });

  test('throws when a leaseProvider bundle is missing', async () => {
    const f = withFundingCoinId(await makeActiveFactory([ALICE, BOB, CAROL]));
    await expect(closeFactory(f, BUNDLES2)).rejects.toThrow(/Missing/);
  });

  test('throws when virtual channels are still open', async () => {
    const f = await makeActiveFactory([ALICE, BOB]);
    const { factory: f2 } = await openVirtualChannel(
      f, ['alice', 'bob'], { alice: 100n, bob: 50n }, BUNDLES2,
    );
    await expect(closeFactory(withFundingCoinId(f2), BUNDLES2)).rejects.toThrow(/virtual channels/);
  });

  test('throws when factory is not active', async () => {
    const f = await createFactory([ALICE, BOB], TOKEN_A, ALICE_BUNDLE);
    await expect(closeFactory(withFundingCoinId(f), BUNDLES2)).rejects.toThrow(/active/);
  });
});

// ─── 10. buildDisputePayload ──────────────────────────────────────────────────

describe('buildDisputePayload', () => {
  test('includes stateLog with dispute entry appended', async () => {
    const f = await makeActiveFactory([ALICE, BOB]);
    const { factory: f2 } = await openVirtualChannel(
      f, ['alice', 'bob'], { alice: 100n, bob: 50n }, BUNDLES2,
    );
    const dispute = buildDisputePayload(f2, '0xevidence');
    expect(dispute.factoryId).toBe(f2.factoryId);
    expect(dispute.latestSequence).toBe(f2.currentSequence);
    expect(dispute.stateLog.at(-1)?.event).toBe('dispute');
    expect(dispute.virtualChannelIds).toHaveLength(1);
    expect(dispute.evidence).toBe('0xevidence');
  });

  test('allocations match factory', async () => {
    const f = await makeActiveFactory([ALICE, BOB, CAROL]);
    expect(buildDisputePayload(f, 'e').allocations).toEqual(f.allocations);
  });

  test('works on a factory still in opening status (no restriction)', async () => {
    const f = await createFactory([ALICE, BOB], TOKEN_A, ALICE_BUNDLE);
    const dispute = buildDisputePayload(f, 'emergency');
    expect(dispute.latestSequence).toBe(0);
    expect(dispute.stateLog.at(-1)?.event).toBe('dispute');
  });
});

// ─── 11. enforceConservation ──────────────────────────────────────────────────

describe('enforceConservation', () => {
  test('passes for a valid factory', async () => {
    const f = await makeActiveFactory([ALICE, BOB]);
    expect(() => enforceConservation(f)).not.toThrow();
  });

  test('throws when allocations are corrupted', async () => {
    const f = await makeActiveFactory([ALICE, BOB]);
    const broken: ChannelFactory = { ...f, allocations: { alice: 9999n, bob: 500n } };
    expect(() => enforceConservation(broken)).toThrow(/conservation/);
  });
});

// ─── 12. committed party-set root (RFC-048 §12.4/§12.5) ───────────────────────

describe('committed party-set root', () => {
  const A = '0x' + '11'.repeat(32);
  const B = '0x' + '22'.repeat(32);
  const C = '0x' + '33'.repeat(32);
  const party = (id: string, pk: string) => ({
    partyId: id,
    publicKeyDigest: pk,
    addressIndex: 0,
    contributionAmount: 1000n,
  });

  test('is deterministic and set-sensitive', () => {
    const parts = [party('a', A), party('b', B)];
    const root = factoryPartySetRoot(parts);
    expect(root).toMatch(/^[0-9a-f]{64}$/);
    expect(factoryPartySetRoot(parts)).toBe(root);
    expect(factoryPartySetRoot([...parts, party('c', C)])).not.toBe(root);
  });

  test('the factory script pins the party-set root immutably', () => {
    const script = buildFactoryScript([party('a', A), party('b', B)]);
    expect(script).toContain(`ASSERT SAMESTATE(${FACTORY_PARTY_ROOT_PORT} ${FACTORY_PARTY_ROOT_PORT})`);
  });

  test('emits the committed root as a funding state variable', () => {
    const root = factoryPartySetRoot([party('a', A), party('b', B)]);
    expect(factoryPartyRootStateVariable(root)).toEqual({
      port: FACTORY_PARTY_ROOT_PORT,
      value: '0x' + root,
      type: 'hex',
    });
    expect(() => factoryPartyRootStateVariable('not-32-bytes')).toThrow();
  });
});

// ─── 13. per-leaf MMR inclusion proof (RFC-048 §12.4) ─────────────────────────

describe('factoryPartyProof', () => {
  const A = '0x' + '11'.repeat(32);
  const B = '0x' + '22'.repeat(32);
  const C = '0x' + '33'.repeat(32);
  const party = (id: string, pk: string) => ({
    partyId: id,
    publicKeyDigest: pk,
    addressIndex: 0,
    contributionAmount: 1000n,
  });

  test('produces a serialized inclusion proof for each party', () => {
    const parts = [party('a', A), party('b', B), party('c', C)];
    for (let i = 0; i < parts.length; i++) {
      expect(factoryPartyProof(parts, i)).toMatch(/^[0-9a-f]+$/);
    }
  });

  test('rejects an out-of-range index', () => {
    expect(() => factoryPartyProof([party('a', A), party('b', B)], 2)).toThrow();
  });
});

// ─── 14. balance set-root (RFC-048 §12.4) ─────────────────────────────────────

describe('factoryBalanceSetRoot', () => {
  const A = '0x' + '11'.repeat(32);
  const B = '0x' + '22'.repeat(32);
  const C = '0x' + '33'.repeat(32);
  const party = (id: string, pk: string, amount: bigint) => ({
    partyId: id,
    publicKeyDigest: pk,
    addressIndex: 0,
    contributionAmount: amount,
  });

  test('commits (pubkey, balance) leaves with rootSum = total', () => {
    const parts = [party('a', A, 700n), party('b', B, 300n)];
    const { root, rootSum } = factoryBalanceSetRoot(parts);
    expect(root).toMatch(/^[0-9a-f]{64}$/);
    expect(rootSum).toBe(1000n);
    expect(factoryBalanceProof(parts, 0)).toMatch(/^[0-9a-f]+$/);
  });

  test('is deterministic and set/amount-sensitive', () => {
    const base = [party('a', A, 700n), party('b', B, 300n)];
    const { root } = factoryBalanceSetRoot(base);
    expect(factoryBalanceSetRoot(base).root).toBe(root);
    expect(factoryBalanceSetRoot([party('a', A, 600n), party('b', B, 300n)]).root).not.toBe(root);
    expect(factoryBalanceSetRoot([...base, party('c', C, 0n)]).root).not.toBe(root);
  });

  test('rejects an out-of-range proof index', () => {
    expect(() => factoryBalanceProof([party('a', A, 1n)], 1)).toThrow();
  });
});

// ─── 15. scalable escape: pre-signed all-party distribution (RFC-048 §12.4) ────

describe('factory distribution (scalable escape)', () => {
  const A = '0x' + '11'.repeat(32);
  const B = '0x' + '22'.repeat(32);
  const party = (id: string, pk: string, amount: bigint) => ({
    partyId: id, publicKeyDigest: pk, addressIndex: 0, contributionAmount: amount,
  });

  test('materializes the committed distribution, matching the balance rootSum', () => {
    const parts = [party('a', A, 700n), party('b', B, 300n)];
    const outs = factoryDistributionOutputs(parts);
    expect(outs).toEqual([
      { address: wotsAddressData(A), amount: 700n, tokenId: '0x00' },
      { address: wotsAddressData(B), amount: 300n, tokenId: '0x00' },
    ]);
    const total = outs.reduce((s, o) => s + o.amount, 0n);
    expect(total).toBe(factoryBalanceSetRoot(parts).rootSum);
  });

  test('builds the pre-signed all-party distribution escape', () => {
    const s = buildFactoryPresignedDistributionScript({ participants: [party('a', A, 1n), party('b', B, 1n)] });
    expect(s).toContain('IF @BLOCK GT PREVSTATE(103) THEN');
    expect(s).toContain('ASSERT MULTISIG(2 ');
    expect(s).toContain('ASSERT SAMESTATE(111 111)');
    expect(s).toContain('ASSERT SAMESTATE(112 112)');
  });

  test('builds the output-enforced distribution covenant', () => {
    const s = buildFactoryDistributionScript({ participants: [party('a', A, 1n), party('b', B, 1n)] });
    expect(s).toContain('ASSERT @TOTOUT EQ 2');
    expect(s).toContain('PREVSTATE(128)');
    expect(s).toContain('ASSERT (SIGNEDBY(');
    // The old compact mode authorized the spend with MULTISIG; the enforced
    // covenant must not fall back to that.
    expect(s).not.toContain('ASSERT MULTISIG(');
  });
});


describe('plan-based factory opening', () => {
  it('reuses the plan factoryId instead of generating a second identity', async () => {
    const plan = await buildFactoryOpening([ALICE, BOB], TOKEN_A, 0);
    const proposer = await proposeFactoryOpening(plan, ALICE_BUNDLE);
    expect(proposer.factoryId).toBe(plan.factory.factoryId);
    expect(proposer.pendingSignatures.alice).toBeInstanceOf(Uint8Array);

    const factory = await createFactoryFromPlan(plan, ALICE_BUNDLE);
    expect(factory.factoryId).toBe(plan.factory.factoryId);
    expect(factory.pendingSignatures.alice).toBeInstanceOf(Uint8Array);
  });
});

// ─── 16. on-chain opening finality (OMN-063 / OMN-169) ───────────────────────

describe('on-chain opening finality', () => {
  const FUNDING_COIN = '0x' + 'cd'.repeat(32);
  const FUNDING_ADDRESS = '0x' + 'ee'.repeat(32);

  function plan(): FactoryOpeningPlan {
    return {
      factory: {
        factoryId: 'f-funded',
        participants: [ALICE, BOB],
        totalValue: 1500n,
        tokenId: TOKEN_A,
        tokenScale: 0,
        allocations: { alice: 1000n, bob: 500n },
        virtualChannels: [],
        currentSequence: 0,
        status: 'opening',
        stateLog: [{
          sequence: 0,
          timestamp: 1,
          event: 'create',
          allocations: { alice: 1000n, bob: 500n },
          virtualChannelIds: [],
        }],
        fundingScript: 'RETURN TRUE',
        fundingAddress: FUNDING_ADDRESS,
        pendingCommitment: 'ab'.repeat(32),
        pendingSignatures: {},
      },
      fundingTxBytes: new Uint8Array([1, 2, 3]),
      fundingCoinId: FUNDING_COIN,
      fundingMaterials: [ALICE, BOB].map((participant) => ({
        partyId: participant.partyId,
        coinProof: new Uint8Array([0x01]),
        script: 'RETURN TRUE',
      })),
      onChain: true,
    };
  }

  const openingSignatures = {
    alice: new Uint8Array(64).fill(0x01),
    bob: new Uint8Array(64).fill(0x02),
  };

  function chain(coinOverrides: Record<string, unknown> = {}) {
    return {
      submitTransaction: jest.fn(async () => ({ success: true, txpowid: 'tx-fund' })),
      getCoin: jest.fn(async () => ({
        coinid: FUNDING_COIN,
        amount: atomsToAmount(1500n),
        address: FUNDING_ADDRESS,
        tokenid: TOKEN_A,
        spent: false,
        created: '95',
        ...coinOverrides,
      })),
      getTip: jest.fn(async () => ({ block: 100, hash: '0x' + '99'.repeat(32) })),
    } as never;
  }

  test('activates only when the funding coin matches the factory', async () => {
    const active = await finalizeFactoryOpening(plan(), { fundingSignatures: openingSignatures, openingSignatures }, chain());
    expect(active.status).toBe('active');
    expect(active.fundingCoinId).toBe(FUNDING_COIN);
  });

  test('stays opening when the coin carries the wrong amount', async () => {
    const pending = await finalizeFactoryOpening(
      plan(),
      { fundingSignatures: openingSignatures, openingSignatures },
      chain({ amount: atomsToAmount(1499n) }),
    );
    expect(pending.status).toBe('opening');
  });

  test('stays opening when the coin has not reached the required depth', async () => {
    const pending = await finalizeFactoryOpening(
      plan(),
      { fundingSignatures: openingSignatures, openingSignatures, minConfirmations: 10 },
      chain({ created: '99' }),
    );
    expect(pending.status).toBe('opening');
  });
});
