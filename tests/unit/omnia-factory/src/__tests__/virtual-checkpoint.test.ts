/**
 * R2-FAC-9 — a host-created factory must be able to open a virtual channel.
 *
 * Every host-created factory is built with checkpoint enforcement (OMN-058), and
 * the VC-open plan refused every checkpoint-mode factory outright. The
 * non-checkpoint "workaround" is not equivalent: with `allocationEnforcement:
 * 'none'` there is no on-chain artifact, so the change is bound by nothing (and
 * the host's option builder never forwards `allowUnenforceableAllocations`
 * anyway).
 *
 * The honest path is that the allocation change *is* a checkpoint: a
 * same-script, same-value successor at `sequence + 1` whose balance ports carry
 * the post-open split. The plan now carries that transaction and signs its
 * digest, so the same N-of-N signatures are the checkpoint's MULTISIG witness.
 * These tests pin the plan, the binding and the validation.
 */

import type { OmniaChannel } from '@totemsdk/omnia';
import { computeOmniaTxDigest } from '@totemsdk/omnia';

import type { ChannelFactory, FactoryParticipant, WotsLeaseBundle } from '../types.js';
import {
  assembleVirtualChannelOpen,
  buildVirtualChannelClose,
  buildVirtualChannelOpen,
  closeVirtualChannel,
  openVirtualChannel,
  signVirtualChannelOpen,
  type VirtualChannelOpenPlan,
  type VirtualChannelOpenSignature,
} from '../virtual.js';
import {
  buildFactoryCheckpoint,
  factoryCheckpointSnapshot,
} from '../checkpoint.js';
import {
  computeFactoryBalanceRoot,
} from '../script.js';

const ADDRESS = '0x' + 'aa'.repeat(32);
const COIN = '0x' + 'bb'.repeat(32);
const ESCAPE_BLOCK = 1_500;

const PARTICIPANTS: FactoryParticipant[] = [
  { partyId: 'alice', publicKeyDigest: '0x' + '11'.repeat(32), addressIndex: 0, contributionAmount: 1000n },
  { partyId: 'bob', publicKeyDigest: '0x' + '22'.repeat(32), addressIndex: 1, contributionAmount: 1000n },
];
const ALLOCATIONS = { alice: 1000n, bob: 1000n };

/** A funder-created, checkpoint-enforced factory (what the host stores). */
function checkpointFactory(over: Partial<ChannelFactory> = {}): ChannelFactory {
  return {
    factoryId: 'factory-host',
    participants: PARTICIPANTS,
    totalValue: 2000n,
    tokenId: '0x00',
    tokenScale: 0,
    allocations: { ...ALLOCATIONS },
    virtualChannels: [],
    currentSequence: 3,
    status: 'active',
    stateLog: [0, 1, 2, 3].map((sequence) => ({
      sequence,
      timestamp: 1 + sequence,
      event: sequence === 0 ? 'create' : 'accept',
      allocations: { ...ALLOCATIONS },
      virtualChannelIds: [],
    })),
    fundingScript: 'RETURN TRUE',
    fundingAddress: ADDRESS,
    fundingCoinId: COIN,
    escapeBlock: ESCAPE_BLOCK,
    enforceCheckpoints: true,
    allocationEnforcement: 'checkpoint',
    pendingSignatures: {},
    ...over,
  } as ChannelFactory;
}

/** The legacy OMN-095 release restriction: no on-chain allocation artifact. */
function offChainFactory(): ChannelFactory {
  return checkpointFactory({
    factoryId: 'factory-offchain',
    enforceCheckpoints: false,
    allocationEnforcement: 'none',
  });
}

function makeBundle(pkd: string): WotsLeaseBundle {
  let counter = 0;
  return {
    leaseProvider: {
      reserveKeyUse: async () => ({
        reservationId: `res-${counter++}`,
        indices: { addressIndex: 0, l1: 0, l2: counter },
        expiresAt: Date.now() + 60_000,
      }),
      commitKeyUse: async () => {},
      burnReservation: async () => {},
    },
    signer: { publicKeyDigest: pkd, sign: async () => new Uint8Array(64).fill(0x42) } as never,
    verify: () => true,
  };
}

const BUNDLES: Record<string, WotsLeaseBundle> = {
  alice: makeBundle(PARTICIPANTS[0]!.publicKeyDigest),
  bob: makeBundle(PARTICIPANTS[1]!.publicKeyDigest),
};

async function signOpen(factory: ChannelFactory, plan: VirtualChannelOpenPlan) {
  const signatures: Record<string, VirtualChannelOpenSignature> = {};
  for (const participant of factory.participants) {
    signatures[participant.partyId] = await signVirtualChannelOpen(
      factory, plan, BUNDLES[participant.partyId]!,
    );
  }
  return signatures;
}

describe('R2-FAC-9: checkpoint-mode VC open plan', () => {
  it('builds the checkpoint that commits the post-open allocation', () => {
    const factory = checkpointFactory();
    const plan = buildVirtualChannelOpen(factory, ['alice', 'bob'], { alice: 200n, bob: 100n }, 'vc-1');

    expect(plan.binding).toBe('checkpoint');
    expect(plan.checkpoint).toBeDefined();
    // Same script, same value, sequence + 1 — the covenant's checkpoint rule.
    expect(plan.checkpoint!.sequence).toBe(4n);
    expect(plan.checkpoint!.output.address).toBe(ADDRESS);
    expect(plan.checkpoint!.output.amount).toBe(2000n);
    expect(plan.checkpoint!.escapeBlock).toBe(BigInt(ESCAPE_BLOCK));

    // The successor coin carries the *new* split, so a unilateral exit pays it.
    // Off-chain allocations drop to 800/900; the coin's per-party claims are
    // unchanged (alice still owns 800 + 200 in the channel), and the checkpoint
    // is what makes that claim split authoritative.
    expect(plan.newAllocations).toEqual({ alice: 800n, bob: 900n });
    const claims = { alice: 1000n, bob: 1000n };
    expect(plan.checkpoint!.balanceRoot).toBe(computeFactoryBalanceRoot(claims));
    const snapshot = factoryCheckpointSnapshot(plan.checkpoint!, factory.participants);
    expect(snapshot.allocations).toEqual(claims);
    expect(snapshot.totalValue).toBe(factory.totalValue);

    // Signed digest is the checkpoint transaction digest: the VC-open
    // signatures are the checkpoint's MULTISIG witness.
    expect(Buffer.from(plan.commitment).toString('hex')).not.toBe(
      Buffer.from(plan.stateCommitment).toString('hex'),
    );
  });

  it('assembles the open and returns the checkpoint to broadcast', async () => {
    const factory = checkpointFactory();
    const plan = buildVirtualChannelOpen(factory, ['alice', 'bob'], { alice: 200n, bob: 100n }, 'vc-1');
    const signatures = await signOpen(factory, plan);

    const { factory: updated, channel, checkpoint, successorCoinId } = assembleVirtualChannelOpen(
      factory, plan, signatures, () => true,
    );

    expect(updated.currentSequence).toBe(4);
    expect(updated.allocations).toEqual({ alice: 800n, bob: 900n });
    expect(updated.virtualChannels).toHaveLength(1);
    expect(channel.channelId).toBe('vc-1');
    expect(checkpoint?.sequence).toBe(4n);
    // The checkpoint consumes the factory coin and creates the next one, so the
    // host can move the record to it once broadcast.
    expect(successorCoinId).toMatch(/^(0x)?[0-9a-f]{64}$/i);
    expect(String(successorCoinId).replace(/^0x/i, '').toLowerCase())
      .not.toBe(COIN.replace(/^0x/i, '').toLowerCase());
  });

  it('opens end to end through openVirtualChannel', async () => {
    const factory = checkpointFactory();
    const { factory: updated, channel, checkpoint } = await openVirtualChannel(
      factory, ['alice', 'bob'], { alice: 200n, bob: 100n }, BUNDLES, 'vc-1',
    );
    expect(channel.channelId).toBe('vc-1');
    expect(updated.currentSequence).toBe(4);
    expect(checkpoint).toBeDefined();
  });

  it('refuses a plan whose signed commitment does not cover its checkpoint', () => {
    const factory = checkpointFactory();
    const plan = buildVirtualChannelOpen(factory, ['alice', 'bob'], { alice: 200n, bob: 100n }, 'vc-1');
    // A checkpoint built for a different coin split (same base state) — must
    // conserve the factory value, so the split moves between the parties.
    const foreign = buildFactoryCheckpoint({
      participants: factory.participants,
      allocations: { alice: 900n, bob: 1100n },
      tokenId: factory.tokenId,
      tokenScale: factory.tokenScale,
      totalValue: factory.totalValue,
      fundingAddress: ADDRESS,
      fundingCoinId: COIN,
      escapeBlock: ESCAPE_BLOCK,
      sequence: 4,
      previousSequence: 3,
    });
    // The peer ships its own checkpoint *and* a signature set over it.
    const tampered: VirtualChannelOpenPlan = {
      ...plan,
      checkpoint: foreign,
      commitment: computeOmniaTxDigest(foreign.draft),
    };
    expect(() => assembleVirtualChannelOpen(factory, tampered, {} as never, () => true))
      .toThrow(/does not match the current factory state/);
  });

  it('refuses a binding that is not the factory coin', () => {
    const factory = checkpointFactory();
    expect(() => buildVirtualChannelOpen(
      factory, ['alice', 'bob'], { alice: 10n, bob: 10n }, 'vc-1',
      { checkpoint: { fundingAddress: ADDRESS, fundingCoinId: '0x' + '99'.repeat(32) } },
    )).toThrow(/not the factory funding coin/);
    expect(() => buildVirtualChannelOpen(
      factory, ['alice', 'bob'], { alice: 10n, bob: 10n }, 'vc-1',
      { checkpoint: { fundingAddress: '0x' + '98'.repeat(32), fundingCoinId: COIN } },
    )).toThrow(/not the factory script/);
    expect(() => buildVirtualChannelOpen(
      factory, ['alice', 'bob'], { alice: 10n, bob: 10n }, 'vc-1',
      { checkpoint: { fundingAddress: ADDRESS, fundingCoinId: COIN, escapeBlock: ESCAPE_BLOCK - 1 } },
    )).toThrow(/changes the committed escape clock/);
  });

  it('says exactly what is missing when the record cannot be checkpoint-bound', () => {
    const noCoin = checkpointFactory({ fundingCoinId: undefined });
    expect(() => buildVirtualChannelOpen(noCoin, ['alice', 'bob'], { alice: 10n, bob: 10n }))
      .toThrow(/names no funding coin/);

    const noEscape = checkpointFactory({ escapeBlock: undefined });
    expect(() => buildVirtualChannelOpen(noEscape, ['alice', 'bob'], { alice: 10n, bob: 10n }))
      .toThrow(/escape clock/);
  });

  it('accepts an explicit binding for an in-memory record', () => {
    const inMemory = checkpointFactory({ fundingCoinId: undefined, escapeBlock: undefined });
    const plan = buildVirtualChannelOpen(
      inMemory,
      ['alice', 'bob'],
      { alice: 10n, bob: 10n },
      'vc-2',
      { checkpoint: { fundingAddress: ADDRESS, fundingCoinId: COIN, escapeBlock: ESCAPE_BLOCK } },
    );
    expect(plan.binding).toBe('checkpoint');
    expect(plan.checkpoint!.draft.inputs[0]?.coinId).toBe(COIN);
  });

  it('rejects a checkpoint with a stale or skipping sequence (OMN-207)', () => {
    const factory = checkpointFactory();
    const plan = buildVirtualChannelOpen(factory, ['alice', 'bob'], { alice: 200n, bob: 100n }, 'vc-1');
    expect(plan.checkpoint!.sequence).toBe(BigInt(factory.currentSequence + 1));
    expect(() => buildFactoryCheckpoint({
      participants: factory.participants,
      allocations: plan.newAllocations,
      tokenId: factory.tokenId,
      tokenScale: factory.tokenScale,
      totalValue: factory.totalValue,
      fundingAddress: ADDRESS,
      fundingCoinId: COIN,
      escapeBlock: ESCAPE_BLOCK,
      sequence: 5,
      previousSequence: 3,
    })).toThrow(/must advance by exactly one/);
  });
});

describe('R2-FAC-9: off-chain factories keep their path', () => {
  it('binds an off-chain open by the state commitment, with no checkpoint', () => {
    const factory = offChainFactory();
    const plan = buildVirtualChannelOpen(factory, ['alice', 'bob'], { alice: 200n, bob: 100n }, 'vc-1');
    expect(plan.binding).toBe('off-chain');
    expect(plan.checkpoint).toBeUndefined();
    expect(Buffer.from(plan.commitment).toString('hex'))
      .toBe(Buffer.from(plan.stateCommitment).toString('hex'));
  });

  it('still opens end to end off chain (regression guard)', async () => {
    const factory = offChainFactory();
    const { factory: updated } = await openVirtualChannel(
      factory, ['alice', 'bob'], { alice: 200n, bob: 100n }, BUNDLES, 'vc-1',
    );
    expect(updated.allocations).toEqual({ alice: 800n, bob: 900n });
  });
});

describe('R2-FAC-9: closing a checkpoint-mode VC', () => {
  function openThenClosePlan() {
    const factory = checkpointFactory();
    const opened = {
      ...factory,
      allocations: { alice: 800n, bob: 900n },
      currentSequence: 4,
      virtualChannels: [{
        channelId: 'vc-1',
        totalValue: 300n,
        balances: { alice: 200n, bob: 100n },
        latestState: { balances: { alice: 250n, bob: 50n } },
      } as unknown as OmniaChannel],
    };
    return { opened, channel: opened.virtualChannels[0]! };
  }

  it('builds the post-close checkpoint that returns the capacity', () => {
    const { opened, channel } = openThenClosePlan();
    const plan = buildVirtualChannelClose(opened, channel);
    expect(plan.binding).toBe('checkpoint');
    expect(plan.newAllocations).toEqual({ alice: 1050n, bob: 950n });
    expect(plan.checkpoint!.sequence).toBe(5n);
    const snapshot = factoryCheckpointSnapshot(plan.checkpoint!, opened.participants);
    expect(snapshot.allocations).toEqual({ alice: 1050n, bob: 950n });
    expect(snapshot.balanceRoot).toBe(computeFactoryBalanceRoot(plan.newAllocations));
  });

  it('refuses the all-in-one close, which cannot return the checkpoint', async () => {
    const { opened, channel } = openThenClosePlan();
    await expect(closeVirtualChannel(opened, channel, BUNDLES))
      .rejects.toThrow(/must be committed with a factory checkpoint transaction/);
  });
});
