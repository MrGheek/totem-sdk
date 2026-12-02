/**
 * RFC-035 B2 — factory opening round-trip over the coordination transport.
 * Mock WOTS bundles (verify: () => true), matching omnia-factory's own tests.
 */

import { createOmniaCoordination } from '@totemsdk/omnia';
import type { OmniaPeer, OmniaMessage } from '@totemsdk/omnia';
import { createFactory as createFactoryStrict, acceptFactory } from '../factory.js';
import { buildFactorySettlement } from '../settlement.js';
import { createFactoryCoordination } from '../coordination.js';
import { buildVirtualChannelOpen } from '../virtual.js';
import type { ChannelFactory, FactoryParticipant, FactorySettlementPayload, WotsLeaseBundle } from '../index.js';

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

const TOKEN_A = '0x00';
const PKD_ALICE = '0x' + 'aa'.repeat(32);
const PKD_BOB = '0x' + 'bb'.repeat(32);

const ALICE: FactoryParticipant = { partyId: 'alice', publicKeyDigest: PKD_ALICE, addressIndex: 0, contributionAmount: 1000n };
const BOB: FactoryParticipant = { partyId: 'bob', publicKeyDigest: PKD_BOB, addressIndex: 1, contributionAmount: 1000n };

function makeMockLeaseProvider() {
  let counter = 0;
  return {
    reserveKeyUse: jest.fn(async () => ({ reservationId: `res-${counter++}`, indices: { addressIndex: 0, l1: 0, l2: counter - 1 }, expiresAt: Date.now() + 60_000 })),
    commitKeyUse: jest.fn(async () => {}),
    burnReservation: jest.fn(async () => {}),
  };
}

function makeBundle(pkd: string): { bundle: WotsLeaseBundle; lease: ReturnType<typeof makeMockLeaseProvider> } {
  const lease = makeMockLeaseProvider();
  return {
    lease,
    bundle: {
      leaseProvider: lease as never,
      signer: { publicKeyDigest: pkd, sign: jest.fn(async () => new Uint8Array(64).fill(pkd.charCodeAt(2))) } as never,
      verify: () => true,
    },
  };
}

function createLink() {
  const listeners: Record<'A' | 'B', Set<(m: OmniaMessage) => void>> = { A: new Set(), B: new Set() };
  const make = (id: 'A' | 'B', other: 'A' | 'B'): OmniaPeer => ({
    pubkey: id,
    channelId: undefined,
    async sendMessage(m: OmniaMessage) {
      await new Promise((r) => setTimeout(r, 0));
      [...listeners[other]].forEach((l) => l(m));
    },
    onMessage(cb) {
      listeners[id].add(cb);
      return () => listeners[id].delete(cb);
    },
    disconnect() {},
    onReconnecting() {
      return () => {};
    },
    onReconnected() {
      return () => {};
    },
  });
  return { A: make('A', 'B'), B: make('B', 'A'), emit: (to: 'A' | 'B', m: OmniaMessage) => [...listeners[to]].forEach((l) => l(m)) };
}

async function waitFor(cond: () => boolean, ms = 15000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('factory opening coordination (RFC-035 B2)', () => {
  it('opens N-of-N: collects the co-signer signature and commits its held lease', async () => {
    const alice = makeBundle(PKD_ALICE);
    const bob = makeBundle(PKD_BOB);
    const { A, B } = createLink();

    const opening = await createFactory([ALICE, BOB], TOKEN_A, alice.bundle);
    expect(opening.status).toBe('opening');

    let opened: ChannelFactory | undefined;
    const aliceFn = createFactoryCoordination({
      factories: new Map([[opening.factoryId, opening]]),
      bundle: alice.bundle,
      verifySignature: () => true,
      onOpened: (f) => {
        opened = f;
      },
    });
    const bobFn = createFactoryCoordination({
      factories: new Map(),
      bundle: bob.bundle,
      verifySignature: () => true,
    });
    const aliceCoord = createOmniaCoordination({ policy: { autoAccept: true }, handlers: aliceFn.handlers });
    const bobCoord = createOmniaCoordination({ policy: { autoAccept: true }, handlers: bobFn.handlers });
    aliceCoord.bindPeer(A);
    bobCoord.bindPeer(B);

    await aliceFn.openFactory(A, aliceCoord, opening);

    await waitFor(() => opened !== undefined);
    // The co-signer commits its lease asynchronously, possibly after Alice's
    // `onOpened` fires — wait for it explicitly to avoid a flaky race.
    await waitFor(() => bob.lease.commitKeyUse.mock.calls.length > 0);
    expect(opened!.status).toBe('active');
    expect(opened!.currentSequence).toBe(1);
    expect(bob.lease.commitKeyUse).toHaveBeenCalled();
    expect(bob.lease.burnReservation).not.toHaveBeenCalled();
  });

  it('rejects a proposal whose commitment does not match the rebuilt factory (OMN-143)', async () => {
    const alice = makeBundle(PKD_ALICE);
    const bob = makeBundle(PKD_BOB);
    const { A, B } = createLink();
    const opening = await createFactory([ALICE, BOB], TOKEN_A, alice.bundle);
    const tampered: ChannelFactory = { ...opening, pendingCommitment: '0x' + 'ee'.repeat(32) };

    const aliceFn = createFactoryCoordination({
      factories: new Map([[opening.factoryId, opening]]),
      bundle: alice.bundle,
      verifySignature: () => true,
    });
    const bobFn = createFactoryCoordination({
      factories: new Map(),
      bundle: bob.bundle,
      verifySignature: () => true,
    });
    const aliceCoord = createOmniaCoordination({ policy: { autoAccept: true }, handlers: aliceFn.handlers });
    const bobCoord = createOmniaCoordination({ policy: { autoAccept: true }, handlers: bobFn.handlers });
    aliceCoord.bindPeer(A);
    bobCoord.bindPeer(B);

    await aliceFn.openFactory(A, aliceCoord, tampered).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(bob.lease.reserveKeyUse).not.toHaveBeenCalled();
    expect(bob.lease.commitKeyUse).not.toHaveBeenCalled();
  });

  it('the co-signer does not sign when approval is denied', async () => {
    const alice = makeBundle(PKD_ALICE);
    const bob = makeBundle(PKD_BOB);
    const { A, B } = createLink();
    const opening = await createFactory([ALICE, BOB], TOKEN_A, alice.bundle);

    let opened: ChannelFactory | undefined;
    const aliceFn = createFactoryCoordination({
      factories: new Map([[opening.factoryId, opening]]),
      bundle: alice.bundle,
      verifySignature: () => true,
      onOpened: (f) => {
        opened = f;
      },
    });
    const bobFn = createFactoryCoordination({
      factories: new Map(),
      bundle: bob.bundle,
      verifySignature: () => true,
      approval: async () => false,
    });
    const aliceCoord = createOmniaCoordination({ policy: { autoAccept: true }, handlers: aliceFn.handlers });
    const bobCoord = createOmniaCoordination({ policy: {}, handlers: bobFn.handlers });
    aliceCoord.bindPeer(A);
    bobCoord.bindPeer(B);

    await aliceFn.openFactory(A, aliceCoord, opening);
    await new Promise((r) => setTimeout(r, 300));

    expect(opened).toBeUndefined();
    expect(bob.lease.commitKeyUse).not.toHaveBeenCalled();
    expect(bob.lease.reserveKeyUse).not.toHaveBeenCalled();
  });
});

describe('factory close coordination (RFC-035 B3)', () => {
  async function makeActive(alice: ReturnType<typeof makeBundle>, bob: ReturnType<typeof makeBundle>): Promise<ChannelFactory> {
    let f = await createFactory([ALICE, BOB], TOKEN_A, alice.bundle);
    f = await acceptFactory(f, bob.bundle);
    return { ...f, fundingCoinId: '0x' + 'ab'.repeat(32) };
  }

  it('closes N-of-N: gathers settlement signatures and commits held leases', async () => {
    const alice = makeBundle(PKD_ALICE);
    const bob = makeBundle(PKD_BOB);
    const { A, B } = createLink();
    const factory = await makeActive(alice, bob);
    expect(factory.status).toBe('active');

    let closed: FactorySettlementPayload | undefined;
    const aliceFn = createFactoryCoordination({
      factories: new Map([[factory.factoryId, factory]]),
      bundle: alice.bundle,
      verifySignature: () => true,
      onClosed: (p) => {
        closed = p;
      },
    });
    const bobFn = createFactoryCoordination({
      factories: new Map([[factory.factoryId, factory]]),
      bundle: bob.bundle,
      verifySignature: () => true,
    });
    const aliceCoord = createOmniaCoordination({ policy: { autoAccept: true }, handlers: aliceFn.handlers });
    const bobCoord = createOmniaCoordination({ policy: { autoAccept: true }, handlers: bobFn.handlers });
    aliceCoord.bindPeer(A);
    bobCoord.bindPeer(B);

    await aliceFn.closeFactory(A, aliceCoord, factory);
    await waitFor(() => closed !== undefined);

    expect(closed!.factoryId).toBe(factory.factoryId);
    expect(closed!.settlementTxHex).toBeTruthy();
    expect(alice.lease.commitKeyUse).toHaveBeenCalled();
    expect(bob.lease.commitKeyUse).toHaveBeenCalled();
    expect(bob.lease.burnReservation).not.toHaveBeenCalled();
  });

  it('rejects a close proposal whose settlement draft does not match local state (B3)', async () => {
    const alice = makeBundle(PKD_ALICE);
    const bob = makeBundle(PKD_BOB);
    const { B, emit } = createLink();
    const factory = await makeActive(alice, bob);

    const bobFn = createFactoryCoordination({
      factories: new Map([[factory.factoryId, factory]]),
      bundle: bob.bundle,
      verifySignature: () => true,
    });
    const bobCoord = createOmniaCoordination({ policy: { autoAccept: true }, handlers: bobFn.handlers });
    bobCoord.bindPeer(B);

    // A draft built from a DIFFERENT factory (tampered allocations) is rejected.
    const tampered = { ...factory, allocations: { alice: 900n, bob: 1100n } };
    const draft = buildFactorySettlement(tampered);

    const reservesBefore = (bob.lease.reserveKeyUse as jest.Mock).mock.calls.length;
    emit('B', {
      type: 'FACTORY_CLOSE_PROPOSAL',
      channelId: factory.factoryId,
      correlationId: factory.factoryId,
      nonce: 1,
      payload: { factoryId: factory.factoryId, draft },
    });
    await new Promise((r) => setTimeout(r, 20));

    // no settlement reservation was made for the tampered draft
    expect((bob.lease.reserveKeyUse as jest.Mock).mock.calls.length).toBe(reservesBefore);
  });
});

describe('virtual channel open coordination (RFC-035 B3)', () => {
  async function makeActive(alice: ReturnType<typeof makeBundle>, bob: ReturnType<typeof makeBundle>): Promise<ChannelFactory> {
    let f = await createFactory([ALICE, BOB], TOKEN_A, alice.bundle);
    f = await acceptFactory(f, bob.bundle);
    return { ...f, fundingCoinId: '0x' + 'ab'.repeat(32) };
  }

  it('opens N-of-N: gathers VC-open signatures and commits held leases', async () => {
    const alice = makeBundle(PKD_ALICE);
    const bob = makeBundle(PKD_BOB);
    const { A, B } = createLink();
    const factory = await makeActive(alice, bob);

    let openedVc: { channelId: string; status: string; totalValue: bigint } | undefined;
    const aliceFn = createFactoryCoordination({
      factories: new Map([[factory.factoryId, factory]]),
      bundle: alice.bundle,
      verifySignature: () => true,
      onVcOpened: (_f, channel) => {
        openedVc = channel;
      },
    });
    const bobFn = createFactoryCoordination({
      factories: new Map([[factory.factoryId, factory]]),
      bundle: bob.bundle,
      verifySignature: () => true,
    });
    const aliceCoord = createOmniaCoordination({ policy: { autoAccept: true }, handlers: aliceFn.handlers });
    const bobCoord = createOmniaCoordination({ policy: { autoAccept: true }, handlers: bobFn.handlers });
    aliceCoord.bindPeer(A);
    bobCoord.bindPeer(B);

    await aliceFn.openVirtualChannel(A, aliceCoord, factory, ['alice', 'bob'], { alice: 100n, bob: 200n });
    await waitFor(() => openedVc !== undefined);

    expect(openedVc!.status).toBe('active');
    expect(openedVc!.totalValue).toBe(300n);
    expect(bob.lease.commitKeyUse).toHaveBeenCalled();
    expect(bob.lease.burnReservation).not.toHaveBeenCalled();
  });

  it('drops the accepted plan so a replayed VC_ACCEPT cannot re-apply it (OMN-171)', async () => {
    const alice = makeBundle(PKD_ALICE);
    const bob = makeBundle(PKD_BOB);
    const { A, B } = createLink();
    const factory = await makeActive(alice, bob);
    const factories = new Map([[factory.factoryId, factory]]);

    let openedVc: { channelId: string } | undefined;
    let openedCount = 0;
    const aliceFn = createFactoryCoordination({
      factories,
      bundle: alice.bundle,
      verifySignature: () => true,
      onVcOpened: (_f, channel) => {
        openedVc = channel;
        openedCount += 1;
      },
    });
    const bobFn = createFactoryCoordination({
      factories: new Map([[factory.factoryId, factory]]),
      bundle: bob.bundle,
      verifySignature: () => true,
    });
    const aliceCoord = createOmniaCoordination({ policy: { autoAccept: true }, handlers: aliceFn.handlers });
    const bobCoord = createOmniaCoordination({ policy: { autoAccept: true }, handlers: bobFn.handlers });
    aliceCoord.bindPeer(A);
    bobCoord.bindPeer(B);

    await aliceFn.openVirtualChannel(A, aliceCoord, factory, ['alice', 'bob'], { alice: 100n, bob: 200n });
    await waitFor(() => openedVc !== undefined);

    const accepted = factories.get(factory.factoryId)!;
    const sequence = accepted.currentSequence;
    expect(accepted.virtualChannels).toHaveLength(1);

    // Bob's signature bytes for the accepted plan (mock signer: fill(pkd char)).
    const duplicate = {
      message: {
        payload: {
          factoryId: factory.factoryId,
          partyId: 'bob',
          signature: new Uint8Array(64).fill(PKD_BOB.charCodeAt(2)),
        },
      },
      correlationId: openedVc!.channelId,
      peer: A,
    };
    await expect((aliceFn.handlers.VC_ACCEPT as (ctx: unknown) => Promise<void>)(duplicate))
      .rejects.toThrow(/no VC plan/);

    const after = factories.get(factory.factoryId)!;
    expect(after.currentSequence).toBe(sequence);
    expect(after.virtualChannels).toHaveLength(1);
    expect(openedCount).toBe(1);
  });
});


// R2-FAC-11: a replayed VC_PROPOSAL re-signed the plan, overwrote the pending
// acceptance and leaked the earlier WOTS reservation. Every signature burns a
// one-time leaf, so a duplicate instruction must not consume another one.
describe('R2-FAC-11 a replayed VC_PROPOSAL does not reserve a second leaf', () => {
  it('answers the replay with the acceptance it already signed', async () => {
    const alice = makeBundle(PKD_ALICE);
    const bob = makeBundle(PKD_BOB);
    let factory = await createFactory([ALICE, BOB], TOKEN_A, alice.bundle);
    factory = await acceptFactory(factory, bob.bundle);
    factory = { ...factory, fundingCoinId: '0x' + 'ab'.repeat(32) };

    const bobFn = createFactoryCoordination({
      factories: new Map([[factory.factoryId, factory]]),
      bundle: bob.bundle,
      verifySignature: () => true,
    });

    const plan = buildVirtualChannelOpen(factory, ['alice', 'bob'], { alice: 100n, bob: 200n }, 'vc-replay');
    const accepts: Array<{ type: string; payload: { partyId?: string; signature?: Uint8Array } }> = [];
    const context = (): unknown => ({
      peer: { pubkey: 'A' },
      from: 'A',
      message: {
        type: 'VC_PROPOSAL',
        channelId: factory.factoryId,
        correlationId: plan.vcId,
        nonce: 1,
        payload: { factoryId: factory.factoryId, plan },
      },
      correlationId: plan.vcId,
      store: {},
      policy: { autoAccept: true, ttlMs: 60_000 },
      send: async (type: string, payload: { partyId?: string; signature?: Uint8Array }) => {
        accepts.push({ type, payload });
      },
      sendTo: async () => {},
    });
    const handler = bobFn.handlers.VC_PROPOSAL as (ctx: unknown) => Promise<void>;
    // `acceptFactory` already consumed one leaf when the factory was activated.
    const reservedBefore = (bob.lease.reserveKeyUse as jest.Mock).mock.calls.length;

    await handler(context());
    await handler(context());

    expect((bob.lease.reserveKeyUse as jest.Mock).mock.calls.length).toBe(reservedBefore + 1);
    expect(accepts).toHaveLength(2);
    expect(accepts.every((accept) => accept.type === 'VC_ACCEPT')).toBe(true);
    // Same signature both times: no second one-time leaf was spent.
    expect(Array.from(accepts[0]!.payload.signature!)).toEqual(Array.from(accepts[1]!.payload.signature!));
    expect(bob.lease.burnReservation).not.toHaveBeenCalled();
  });

  it('refuses a second proposal for the same vcId that covers another commitment', async () => {
    const alice = makeBundle(PKD_ALICE);
    const bob = makeBundle(PKD_BOB);
    let factory = await createFactory([ALICE, BOB], TOKEN_A, alice.bundle);
    factory = await acceptFactory(factory, bob.bundle);
    factory = { ...factory, fundingCoinId: '0x' + 'ab'.repeat(32) };

    const bobFn = createFactoryCoordination({
      factories: new Map([[factory.factoryId, factory]]),
      bundle: bob.bundle,
      verifySignature: () => true,
    });

    const original = buildVirtualChannelOpen(factory, ['alice', 'bob'], { alice: 100n, bob: 200n }, 'vc-replay');
    const other = buildVirtualChannelOpen(factory, ['alice', 'bob'], { alice: 150n, bob: 150n }, 'vc-replay');
    expect(Array.from(other.commitment)).not.toEqual(Array.from(original.commitment));

    const contextFor = (plan: typeof original): unknown => ({
      peer: { pubkey: 'A' },
      from: 'A',
      message: {
        type: 'VC_PROPOSAL',
        channelId: factory.factoryId,
        correlationId: plan.vcId,
        nonce: 1,
        payload: { factoryId: factory.factoryId, plan },
      },
      correlationId: plan.vcId,
      store: {},
      policy: { autoAccept: true, ttlMs: 60_000 },
      send: async () => {},
      sendTo: async () => {},
    });
    const handler = bobFn.handlers.VC_PROPOSAL as (ctx: unknown) => Promise<void>;
    const reservedBefore = (bob.lease.reserveKeyUse as jest.Mock).mock.calls.length;

    await handler(contextFor(original));
    await expect(handler(contextFor(other))).rejects.toThrow(/does not match the pending acceptance/);
    expect((bob.lease.reserveKeyUse as jest.Mock).mock.calls.length).toBe(reservedBefore + 1);
  });
});
