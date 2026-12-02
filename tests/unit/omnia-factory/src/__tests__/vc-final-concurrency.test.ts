/**
 * CONC-8 / R2-CON-5 — one writer owns a factory across *all* of its record keys.
 *
 * A factory is one object (`factories.set(factoryId, …)`) but virtual-channel
 * traffic is keyed by the channel: two VC finalisations for the same factory
 * arrive under two different correlation keys (`vcId`). Each plan is built
 * against the same base record and therefore both claim `sequence + 1`. If the
 * coordination layer let both apply, the second write would overwrite the first
 * at the same sequence — one accepted VC would vanish and its allocation
 * deduction would be lost (or applied twice).
 *
 * The host locks every writer under `factory:<id>`; this test exercises the
 * factory package's coordination layer directly (no host, no store) to prove
 * that the layer itself refuses the second claim: OMN-171's plan/factory
 * binding re-reads the record and rejects a plan that no longer names the next
 * sequence.
 */

import { createOmniaCoordination } from '@totemsdk/omnia';
import type { OmniaMessage, OmniaPeer } from '@totemsdk/omnia';
import { acceptFactory, createFactory as createFactoryStrict } from '../factory.js';
import { createFactoryCoordination } from '../coordination.js';
import type { VirtualChannelOpenPlan } from '../virtual.js';
import type { ChannelFactory, FactoryParticipant, WotsLeaseBundle } from '../index.js';

// Non-checkpoint factory: this test is about two VC finals racing for one
// factory record, not about checkpoint anchoring.
const createFactory = (
  participants: Parameters<typeof createFactoryStrict>[0],
  tokenId: Parameters<typeof createFactoryStrict>[1],
  bundle: Parameters<typeof createFactoryStrict>[2],
) => createFactoryStrict(
  participants,
  tokenId,
  bundle,
  undefined,
  undefined,
  undefined,
  { settlement: 'per-party', enforceCheckpoints: false, allowUnenforceableAllocations: true },
);

const TOKEN_A = '0x00';
const PKD_ALICE = '0x' + 'aa'.repeat(32);
const PKD_BOB = '0x' + 'bb'.repeat(32);

const ALICE: FactoryParticipant = { partyId: 'alice', publicKeyDigest: PKD_ALICE, addressIndex: 0, contributionAmount: 1000n };
const BOB: FactoryParticipant = { partyId: 'bob', publicKeyDigest: PKD_BOB, addressIndex: 1, contributionAmount: 1000n };

function makeMockLeaseProvider() {
  let counter = 0;
  return {
    reserveKeyUse: jest.fn(async () => ({
      reservationId: `res-${counter++}`,
      indices: { addressIndex: 0, l1: 0, l2: counter - 1 },
      expiresAt: Date.now() + 60_000,
    })),
    commitKeyUse: jest.fn(async () => {}),
    burnReservation: jest.fn(async () => {}),
  };
}

function makeBundle(pkd: string): { bundle: WotsLeaseBundle } {
  const lease = makeMockLeaseProvider();
  return {
    bundle: {
      leaseProvider: lease as never,
      signer: { publicKeyDigest: pkd, sign: jest.fn(async () => new Uint8Array(64).fill(pkd.charCodeAt(2))) } as never,
      verify: () => true,
    },
  };
}

/** A peer that records sends without delivering them: we drive the handlers. */
function recordingPeer(pubkey: string, sent: OmniaMessage[]): OmniaPeer {
  return {
    pubkey,
    channelId: undefined,
    async sendMessage(message: OmniaMessage) {
      sent.push(message);
    },
    onMessage() {
      return () => {};
    },
    disconnect() {},
    onReconnecting() {
      return () => {};
    },
    onReconnected() {
      return () => {};
    },
  };
}

function vcAcceptContext(
  factoryId: string,
  correlationId: string,
  partyId: string,
  signature: Uint8Array,
): unknown {
  return {
    peer: { pubkey: 'B' },
    from: 'B',
    message: {
      type: 'VC_ACCEPT',
      channelId: factoryId,
      correlationId,
      nonce: 1,
      payload: { factoryId, partyId, signature },
    },
    correlationId,
    store: {},
    policy: { autoAccept: true, ttlMs: 60_000 },
    send: async () => {},
    sendTo: async () => {},
  };
}

const sumAllocations = (factory: ChannelFactory): bigint =>
  Object.values(factory.allocations).reduce((total, amount) => total + amount, 0n);

const sumChannels = (factory: ChannelFactory): bigint =>
  factory.virtualChannels.reduce((total, channel) => total + channel.totalValue, 0n);

describe('CONC-8 one factory record across concurrent VC finalisations (R2-CON-5)', () => {
  it('applies one of two concurrent VC finals at sequence+1, refuses the other and conserves allocations', async () => {
    const alice = makeBundle(PKD_ALICE);
    const bob = makeBundle(PKD_BOB);

    let factory = await createFactory([ALICE, BOB], TOKEN_A, alice.bundle);
    factory = await acceptFactory(factory, bob.bundle);
    factory = { ...factory, fundingCoinId: '0x' + 'ab'.repeat(32) };
    expect(factory.status).toBe('active');
    const baseSequence = factory.currentSequence;
    const baseAllocations = { ...factory.allocations };

    const factories = new Map([[factory.factoryId, factory]]);
    const opened: string[] = [];
    const aliceFn = createFactoryCoordination({
      factories,
      bundle: alice.bundle,
      verifySignature: () => true,
      onVcOpened: (_factory, channel) => {
        opened.push(channel.channelId);
      },
    });
    const coordination = createOmniaCoordination({
      policy: { autoAccept: true },
      handlers: aliceFn.handlers,
    });
    const sent: OmniaMessage[] = [];
    const peer = recordingPeer('B', sent);
    coordination.bindPeer(peer);

    // Two plans built from the SAME base record, under two different
    // correlation keys (the two generated VC ids). Both claim baseSequence + 1.
    await aliceFn.openVirtualChannel(peer, coordination, factory, ['alice', 'bob'], { alice: 100n, bob: 200n });
    await aliceFn.openVirtualChannel(peer, coordination, factory, ['alice', 'bob'], { alice: 300n, bob: 50n });

    const plans = sent
      .filter((message) => message.type === 'VC_PROPOSAL')
      .map((message) => (message.payload as { plan: VirtualChannelOpenPlan }).plan);
    expect(plans).toHaveLength(2);
    expect(plans[0]!.vcId).not.toBe(plans[1]!.vcId);
    // Both were built against the one local record and both claim the same next
    // sequence — the collision this invariant is about.
    expect(plans.map((plan) => plan.newSequence)).toEqual([baseSequence + 1, baseSequence + 1]);

    // The initiator held its own signature for both plans; the co-signer's
    // acceptance is what arrives concurrently, one per correlation key.
    const handler = aliceFn.handlers.VC_ACCEPT as (ctx: unknown) => Promise<void>;
    const peerSignature = new Uint8Array(64).fill('b'.charCodeAt(0));

    const results = await Promise.allSettled(
      plans.map((plan) => handler(vcAcceptContext(factory.factoryId, plan.vcId, 'bob', peerSignature))),
    );

    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toMatch(
      /plan does not match the current factory state/,
    );

    const after = factories.get(factory.factoryId)!;
    // Exactly one writer claimed sequence+1.
    expect(after.currentSequence).toBe(baseSequence + 1);
    expect(after.stateLog.filter((entry) => entry.sequence === baseSequence + 1)).toHaveLength(1);
    expect(opened).toHaveLength(1);

    // Exactly one virtual channel exists, and it is the one whose finalisation
    // succeeded — the refused plan did not partially apply.
    const winnerIndex = results.findIndex((result) => result.status === 'fulfilled');
    const winner = plans[winnerIndex]!;
    const loser = plans[winnerIndex === 0 ? 1 : 0]!;
    expect(after.virtualChannels.map((channel) => channel.channelId)).toEqual([winner.vcId]);
    expect(opened).toEqual([winner.vcId]);
    expect(after.virtualChannels.some((channel) => channel.channelId === loser.vcId)).toBe(false);

    // The winning plan's split is the one committed; the loser's deduction was
    // not applied on top of it.
    expect(after.allocations.alice).toBe(baseAllocations.alice! - winner.amounts.alice);
    expect(after.allocations.bob).toBe(baseAllocations.bob! - winner.amounts.bob);
    expect(after.allocations.alice).not.toBe(
      baseAllocations.alice! - winner.amounts.alice - loser.amounts.alice,
    );
    expect(after.totalValue).toBe(factory.totalValue);
    expect(sumAllocations(after) + sumChannels(after)).toBe(after.totalValue);
  });
});
