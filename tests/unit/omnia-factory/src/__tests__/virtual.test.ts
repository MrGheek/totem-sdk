/**
 * Virtual-channel plan binding (OMN-171).
 *
 * A plan is a commitment over the factory's *next* state. Assembly must rebuild
 * it from the current factory so a plan built from an older base, or replayed
 * after it was applied, cannot roll the factory back / regress the sequence.
 */

import {
  buildVirtualChannelOpen,
  signVirtualChannelOpen,
  assembleVirtualChannelOpen,
  buildVirtualChannelClose,
  signVirtualChannelClose,
  assembleVirtualChannelClose,
  openVirtualChannel,
} from '../virtual.js';
import { createFactory as createFactoryStrict, acceptFactory } from '../factory.js';
import type {
  ChannelFactory,
  FactoryParticipant,
  WotsLeaseBundle,
  VirtualChannelOpenSignature,
} from '../index.js';

const createFactory = (
  participants: FactoryParticipant[],
  bundle: WotsLeaseBundle,
) => createFactoryStrict(
  participants,
  '0x00',
  bundle,
  undefined,
  0,
  undefined,
  { settlement: 'per-party', enforceCheckpoints: false, allowUnenforceableAllocations: true },
);

const ALICE: FactoryParticipant = {
  partyId: 'alice',
  publicKeyDigest: '0x' + 'aa'.repeat(32),
  addressIndex: 0,
  contributionAmount: 1000n,
};
const BOB: FactoryParticipant = {
  partyId: 'bob',
  publicKeyDigest: '0x' + 'bb'.repeat(32),
  addressIndex: 1,
  contributionAmount: 1000n,
};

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

const ALICE_BUNDLE = makeBundle(ALICE.publicKeyDigest);
const BOB_BUNDLE = makeBundle(BOB.publicKeyDigest);
const BUNDLES = { alice: ALICE_BUNDLE, bob: BOB_BUNDLE };

async function activeFactory(): Promise<ChannelFactory> {
  let factory = await createFactory([ALICE, BOB], ALICE_BUNDLE);
  factory = await acceptFactory(factory, BOB_BUNDLE);
  return factory;
}

async function signOpen(factory: ChannelFactory, plan: ReturnType<typeof buildVirtualChannelOpen>) {
  const signatures: Record<string, VirtualChannelOpenSignature> = {};
  for (const party of factory.participants) {
    signatures[party.partyId] = await signVirtualChannelOpen(
      factory,
      plan,
      BUNDLES[party.partyId as 'alice' | 'bob'],
    );
  }
  return signatures;
}

describe('virtual-channel open plan binding (OMN-171)', () => {
  it('assembles a plan built from the current factory', async () => {
    const factory = await activeFactory();
    const plan = buildVirtualChannelOpen(factory, ['alice', 'bob'], { alice: 200n, bob: 100n });
    const signatures = await signOpen(factory, plan);

    const { factory: updated, channel } = assembleVirtualChannelOpen(
      factory, plan, signatures, () => true,
    );

    expect(updated.currentSequence).toBe(factory.currentSequence + 1);
    expect(updated.allocations).toEqual({ alice: 800n, bob: 900n });
    expect(updated.virtualChannels).toHaveLength(1);
    expect(channel.channelId).toBe(plan.vcId);
  });

  it('rejects a plan built from an older factory base', async () => {
    const factory = await activeFactory();
    const stale = buildVirtualChannelOpen(factory, ['alice', 'bob'], { alice: 200n, bob: 100n });
    const signatures = await signOpen(factory, stale);

    // Move the factory on before the stale plan is assembled.
    const { factory: moved } = await openVirtualChannel(
      factory, ['alice', 'bob'], { alice: 100n, bob: 100n }, BUNDLES, 'vc-first',
    );

    expect(() => assembleVirtualChannelOpen(moved, stale, signatures, () => true))
      .toThrow(/does not match the current factory state/);
  });

  it('refuses a replay instead of regressing the sequence', async () => {
    const factory = await activeFactory();
    const plan = buildVirtualChannelOpen(factory, ['alice', 'bob'], { alice: 200n, bob: 100n });
    const signatures = await signOpen(factory, plan);

    const first = assembleVirtualChannelOpen(factory, plan, signatures, () => true);
    const sequence = first.factory.currentSequence;

    expect(() => assembleVirtualChannelOpen(first.factory, plan, signatures, () => true))
      .toThrow(/does not match the current factory state/);
    expect(first.factory.currentSequence).toBe(sequence);
    expect(first.factory.virtualChannels).toHaveLength(1);
  });

  it('does not store a peer-supplied allocation map', async () => {
    const factory = await activeFactory();
    const plan = buildVirtualChannelOpen(factory, ['alice', 'bob'], { alice: 200n, bob: 100n });
    const signatures = await signOpen(factory, plan);

    const tampered = { ...plan, newAllocations: { alice: 0n, bob: 2000n }, newVcIds: ['vc-forged'] };
    const { factory: updated } = assembleVirtualChannelOpen(factory, tampered, signatures, () => true);

    expect(updated.allocations).toEqual({ alice: 800n, bob: 900n });
    expect(updated.virtualChannels.map((vc) => vc.channelId)).toEqual([plan.vcId]);
  });
});

describe('virtual-channel close plan binding (OMN-171)', () => {
  it('assembles a close plan built from the current factory', async () => {
    const factory = await activeFactory();
    const { factory: opened, channel } = await openVirtualChannel(
      factory, ['alice', 'bob'], { alice: 200n, bob: 100n }, BUNDLES,
    );
    const plan = buildVirtualChannelClose(opened, channel);

    const signatures: Record<string, VirtualChannelOpenSignature> = {};
    for (const party of opened.participants) {
      signatures[party.partyId] = await signVirtualChannelClose(
        opened, plan, BUNDLES[party.partyId as 'alice' | 'bob'],
      );
    }

    const closed = assembleVirtualChannelClose(opened, plan, signatures, () => true);
    expect(closed.currentSequence).toBe(opened.currentSequence + 1);
    expect(closed.virtualChannels).toHaveLength(0);
    expect(closed.allocations).toEqual({ alice: 1000n, bob: 1000n });
  });

  it('refuses a replayed close against the already-closed factory', async () => {
    const factory = await activeFactory();
    const { factory: opened, channel } = await openVirtualChannel(
      factory, ['alice', 'bob'], { alice: 200n, bob: 100n }, BUNDLES,
    );
    const plan = buildVirtualChannelClose(opened, channel);
    const signatures: Record<string, VirtualChannelOpenSignature> = {};
    for (const party of opened.participants) {
      signatures[party.partyId] = await signVirtualChannelClose(
        opened, plan, BUNDLES[party.partyId as 'alice' | 'bob'],
      );
    }

    const closed = assembleVirtualChannelClose(opened, plan, signatures, () => true);
    expect(() => assembleVirtualChannelClose(closed, plan, signatures, () => true))
      .toThrow(/not found in factory/);
  });

  it('rejects a close plan whose split does not belong to the channel', async () => {
    const factory = await activeFactory();
    const { factory: opened, channel } = await openVirtualChannel(
      factory, ['alice', 'bob'], { alice: 200n, bob: 100n }, BUNDLES,
    );
    const plan = buildVirtualChannelClose(opened, channel);
    const tampered = { ...plan, finalAllocations: { alice: 250n, bob: 50n } };
    const signatures: Record<string, VirtualChannelOpenSignature> = {};
    for (const party of opened.participants) {
      signatures[party.partyId] = await signVirtualChannelClose(
        opened, plan, BUNDLES[party.partyId as 'alice' | 'bob'],
      );
    }

    expect(() => assembleVirtualChannelClose(opened, tampered, signatures, () => true))
      .toThrow(/does not match the current factory state/);
  });
});
