/**
 * Durable factory signing-state store tests (RFC-007 G9).
 *
 * Recovery ownership: pending commitments, partial-signature counts, and the
 * state log survive a host restart with **no partial-funding loss**. The
 * crash-window gate is: kill the host mid-signing-round (some parties have
 * signed `pendingCommitment`, others have not), restart over the same adapter,
 * and the reopened registry must resume with every collected signature intact
 * and the funding allocations unchanged.
 *
 * Corrupt or version-mismatched records are surfaced (`corrupt`),
 * never reinitialised as absence.
 */

import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { MemoryStore } from '@totemsdk/storage';
import { FileStore } from '@totemsdk/storage/fs';
import { StorageError } from '@totemsdk/storage/errors';
import { createDurableFactoryStore } from '../durable-factory-store.js';
import { createFactory, acceptFactory, reallocate, enforceConservation } from '../factory.js';
import type { ChannelFactory, FactoryParticipant, WotsLeaseBundle } from '../types.js';

const VOLATILE = { requireAckMode: 'volatile' as const };

// ─── Mock helpers (mirror factory.test.ts) ────────────────────────────────────

function makeMockBundle(pkd: string): WotsLeaseBundle {
  return {
    leaseProvider: {
      reserveKeyUse: jest.fn(async () => ({
        reservationId: `res-${Math.random()}`,
        indices: { addressIndex: 0, l1: 0, l2: 0 },
        expiresAt: Date.now() + 60_000,
      })),
      commitKeyUse:    jest.fn(async () => {}),
      burnReservation: jest.fn(async () => {}),
    },
    signer: { publicKeyDigest: pkd, sign: jest.fn(async () => new Uint8Array(64).fill(0x42)) },
    verify: () => true,
  };
}

const ALICE: FactoryParticipant = {
  partyId: 'alice', publicKeyDigest: '0x' + 'aa'.repeat(32), addressIndex: 0,
  contributionAmount: 1000n, settlementAddress: '0x' + 'a1'.repeat(32),
};
const BOB: FactoryParticipant = {
  partyId: 'bob', publicKeyDigest: '0x' + 'bb'.repeat(32), addressIndex: 1,
  contributionAmount: 500n, settlementAddress: '0x' + 'b2'.repeat(32),
};
const CAROL: FactoryParticipant = {
  partyId: 'carol', publicKeyDigest: '0x' + 'cc'.repeat(32), addressIndex: 2,
  contributionAmount: 500n, settlementAddress: '0x' + 'c3'.repeat(32),
};

/** Open a 3-party factory with exactly 2 of 3 signatures collected (mid-round). */
async function factoryMidSigningRound(): Promise<ChannelFactory> {
  const bundles: Record<string, WotsLeaseBundle> = {
    alice: makeMockBundle(ALICE.publicKeyDigest),
    bob:   makeMockBundle(BOB.publicKeyDigest),
  };
  let f = await createFactory([ALICE, BOB, CAROL], '0x00', bundles.alice);
  f = await acceptFactory(f, bundles.bob, { settlementAddress: BOB.settlementAddress });
  // carol's signature is intentionally NOT collected — the crash hits here.
  expect(f.status).toBe('opening');
  expect(Object.keys(f.pendingSignatures)).toEqual(['alice', 'bob']);
  return f;
}

/**
 * An active 2-party factory in non-checkpoint mode, so `reallocate` (an
 * off-chain allocation change) is permitted. R2-FAC-4 uses it to exercise the
 * guarded write path for allocation changes.
 */
async function nonCheckpointActiveFactory(): Promise<ChannelFactory> {
  const aliceBundle = makeMockBundle(ALICE.publicKeyDigest);
  const bobBundle = makeMockBundle(BOB.publicKeyDigest);
  let factory = await createFactory(
    [ALICE, BOB],
    '0x00',
    aliceBundle,
    undefined,
    0,
    undefined,
    { settlement: 'per-party', enforceCheckpoints: false, allowUnenforceableAllocations: true },
  );
  factory = await acceptFactory(factory, bobBundle, { settlementAddress: BOB.settlementAddress });
  expect(factory.status).toBe('active');
  return factory;
}

describe('createDurableFactoryStore', () => {
  describe('MemoryStore (volatile) — parity', () => {
    it('persists and retrieves a factory', async () => {
      const store = createDurableFactoryStore(new MemoryStore(), VOLATILE);
      const factory = await factoryMidSigningRound();
      await store.saveFactory(factory);

      const reopened = await store.getFactory(factory.factoryId);
      expect(reopened).toBeDefined();
      expect(reopened?.factoryId).toBe(factory.factoryId);
      expect(reopened?.totalValue).toBe(2000n);
      // Partial signatures survive as byte arrays.
      expect(reopened?.pendingSignatures).toHaveProperty('alice');
      expect(reopened?.pendingSignatures.alice).toEqual(new Uint8Array(64).fill(0x42));
    });

    it('OMN-115: refuses a stale factory record that would roll back the sequence', async () => {
      const store = createDurableFactoryStore(new MemoryStore(), VOLATILE);
      const factory = await factoryMidSigningRound();
      const newer: ChannelFactory = { ...factory, currentSequence: factory.currentSequence + 2 };
      const stale: ChannelFactory = { ...factory, currentSequence: factory.currentSequence + 1 };
      await store.saveFactory(newer);
      await expect(store.saveFactory(stale)).rejects.toMatchObject({ code: 'write-failed' });
      expect((await store.getFactory(factory.factoryId))?.currentSequence).toBe(newer.currentSequence);
      // Replaying the same sequence is idempotent.
      await store.saveFactory(newer);
      expect((await store.getFactory(factory.factoryId))?.currentSequence).toBe(newer.currentSequence);
    });

    it('OMN-142: refuses a conflicting write at the same sequence', async () => {
      const store = createDurableFactoryStore(new MemoryStore(), VOLATILE);
      const factory = await factoryMidSigningRound();
      const closed: ChannelFactory = {
        ...factory,
        currentSequence: factory.currentSequence + 1,
        status: 'closed',
      };
      await store.saveFactory(closed);

      await expect(store.saveFactory({ ...closed, status: 'active' }))
        .rejects.toMatchObject({ code: 'write-failed' });
      expect((await store.getFactory(factory.factoryId))?.status).toBe('closed');

      // An identical replay is still a no-op.
      await store.saveFactory(closed);
    });

    it('lists all factories', async () => {
      const store = createDurableFactoryStore(new MemoryStore(), VOLATILE);
      const f = await createFactory([ALICE, BOB], '0x00', makeMockBundle(ALICE.publicKeyDigest));
      const f2 = await createFactory([BOB, ALICE], '0x00', makeMockBundle(BOB.publicKeyDigest));
      await store.saveFactory(f);
      await store.saveFactory(f2);
      expect(await store.listFactories()).toHaveLength(2);
    });

    it('preserves bigint amounts and Uint8Array signatures through the codec', async () => {
      const adapter = new MemoryStore();
      const store = createDurableFactoryStore(adapter, VOLATILE);
      const factory = await factoryMidSigningRound();
      await store.saveFactory(factory);

      const raw = await adapter.get<{ state: { factories: Record<string, ChannelFactory> } }>(
        'totem_omnia_factory:v1:snapshot',
      );
      const stored = raw?.state.factories[factory.factoryId];
      expect(stored?.totalValue).toBe(2000n);
      expect(stored?.participants[0].contributionAmount).toBe(1000n);
      expect(stored?.pendingSignatures.alice).toBeInstanceOf(Uint8Array);
    });
  });

  describe('FileStore (durable) — crash-window and corruption', () => {
    let dir: string;

    beforeEach(async () => {
      dir = await fs.mkdtemp(join(tmpdir(), 'totem-omnia-factory-'));
    });

    afterEach(async () => {
      await fs.rm(dir, { recursive: true, force: true });
    });

    it('resumes a mid-signing-round factory after a restart with no partial-funding loss', async () => {
      // ── Round 1: proposer + one counterparty sign; host crashes. ──
      let store = createDurableFactoryStore(new FileStore(dir));
      const factory = await factoryMidSigningRound();
      await store.saveFactory(factory);

      // ── Restart (brand-new store instance, same on-disk adapter). ──
      store = createDurableFactoryStore(new FileStore(dir));
      expect(await store.hasState()).toBe(true);
      const resumed = await store.getFactory(factory.factoryId);
      expect(resumed).toBeDefined();

      // Pending commitment and partial-signature counts survive.
      expect(resumed!.pendingCommitment).toBe(factory.pendingCommitment);
      expect(Object.keys(resumed!.pendingSignatures).sort()).toEqual(['alice', 'bob']);

      // Funding allocations unchanged — no partial-funding loss.
      expect(resumed!.allocations.alice).toBe(1000n);
      expect(resumed!.allocations.bob).toBe(500n);
      expect(resumed!.allocations.carol).toBe(500n);
      expect(resumed!.totalValue).toBe(2000n);

      // ── Round 2: carol signs and the round completes on the resumed state. ──
      const carolBundle = makeMockBundle(CAROL.publicKeyDigest);
      const completed = await acceptFactory(resumed!, carolBundle, {
        settlementAddress: CAROL.settlementAddress,
      });
      expect(completed.status).toBe('active');
      expect(Object.keys(completed.pendingSignatures)).toHaveLength(0);
      enforceConservation(completed);

      await store.saveFactory(completed);
      const finalCheck = await store.getFactory(factory.factoryId);
      expect(finalCheck!.status).toBe('active');
    });

    it('does not fail-open on a corrupt registry record (strict)', async () => {
      const adapter = new FileStore(dir);
      const store = createDurableFactoryStore(adapter);
      const factory = await createFactory([ALICE, BOB], '0x00', makeMockBundle(ALICE.publicKeyDigest));
      await store.saveFactory(factory);

      await adapter.set('totem_omnia_factory:v1:snapshot', { shreds: true });
      await expect(store.getFactory(factory.factoryId)).rejects.toMatchObject({ code: 'corrupt' });
      // Presence is never reinitialised away.
      expect(await store.hasState()).toBe(true);
    });

    it('refuses an unsupported record version instead of reinitialising', async () => {
      const adapter = new FileStore(dir);
      const store = createDurableFactoryStore(adapter);
      const factory = await createFactory([ALICE, BOB], '0x00', makeMockBundle(ALICE.publicKeyDigest));
      await store.saveFactory(factory);

      await adapter.set('totem_omnia_factory:v1:snapshot', {
        version: 99,
        revision: 1,
        savedAt: Date.now(),
        state: { factories: {} },
      });
      await expect(store.getFactory(factory.factoryId)).rejects.toThrow(StorageError);
    });

    it('rejects a volatile adapter under the durable default (no silent downgrade)', () => {
      expect(() => createDurableFactoryStore(new MemoryStore())).toThrow(
        /acknowledges "volatile" but consumer requires "durably-acknowledged"/,
      );
    });
  });

  /**
   * R2-FAC-4: the OMN-142 guard was only reachable from `saveFactory`, and
   * nothing in this package ever constructed a store — so the factory write path
   * (`acceptFactory`, `reallocate`) could not benefit from it. These tests go
   * through the *state-machine* path with a store attached, which is the path a
   * host actually uses; a conflict must be refused there, not only in the store.
   */
  describe('R2-FAC-4: the guard is wired into the factory write path', () => {
    it('persists a completed accept through the guarded path', async () => {
      const store = createDurableFactoryStore(new MemoryStore(), VOLATILE);
      const factory = await factoryMidSigningRound();
      const carolBundle = makeMockBundle(CAROL.publicKeyDigest);

      const completed = await acceptFactory(factory, carolBundle, {
        settlementAddress: CAROL.settlementAddress,
        store,
      });
      expect(completed.status).toBe('active');

      const persisted = await store.getFactory(factory.factoryId);
      expect(persisted?.status).toBe('active');
      expect(persisted?.currentSequence).toBe(1);
      expect(persisted?.allocations.alice).toBe(1000n);
    });

    it('refuses acceptFactory when the store holds a conflicting record at the same sequence', async () => {
      const store = createDurableFactoryStore(new MemoryStore(), VOLATILE);
      const factory = await factoryMidSigningRound();
      // Another writer (or a racing host) already claimed the sequence this
      // accept is about to write, with different content. Two payloads at one
      // sequence are two different views of the same signed state.
      await store.saveFactory({ ...factory, currentSequence: 1, status: 'closed' });

      const carolBundle = makeMockBundle(CAROL.publicKeyDigest);
      await expect(acceptFactory(factory, carolBundle, {
        settlementAddress: CAROL.settlementAddress,
        store,
      })).rejects.toMatchObject({ code: 'write-failed' });

      // The conflicting record was not replaced by the losing writer.
      expect((await store.getFactory(factory.factoryId))?.status).toBe('closed');
    });

    it('refuses reallocate when the store holds a conflicting record at the same sequence', async () => {
      const store = createDurableFactoryStore(new MemoryStore(), VOLATILE);
      const factory = await nonCheckpointActiveFactory();

      // The reallocation will land at sequence 2; the store already holds a
      // different split at that sequence.
      await store.saveFactory({
        ...factory,
        currentSequence: 2,
        allocations: { alice: 0n, bob: 1500n },
      });

      await expect(reallocate(
        factory,
        'alice',
        'bob',
        100n,
        {
          alice: makeMockBundle(ALICE.publicKeyDigest),
          bob:   makeMockBundle(BOB.publicKeyDigest),
        },
        { store },
      )).rejects.toMatchObject({ code: 'write-failed' });

      expect((await store.getFactory(factory.factoryId))?.allocations.alice).toBe(0n);
    });

    it('persists a clean reallocation through the guarded path', async () => {
      const store = createDurableFactoryStore(new MemoryStore(), VOLATILE);
      const factory = await nonCheckpointActiveFactory();

      const reallocated = await reallocate(
        factory,
        'alice',
        'bob',
        100n,
        {
          alice: makeMockBundle(ALICE.publicKeyDigest),
          bob:   makeMockBundle(BOB.publicKeyDigest),
        },
        { store },
      );
      expect(reallocated.allocations).toEqual({ alice: 900n, bob: 600n });
      expect((await store.getFactory(factory.factoryId))?.allocations).toEqual({ alice: 900n, bob: 600n });
    });

    it('lets an opening gain a signature at the same sequence (not a fork)', async () => {
      const store = createDurableFactoryStore(new MemoryStore(), VOLATILE);
      const factory = await createFactory(
        [ALICE, BOB, CAROL],
        '0x00',
        makeMockBundle(ALICE.publicKeyDigest),
      );
      await store.saveFactory(factory); // sequence 0, alice signed

      const withBob = await acceptFactory(factory, makeMockBundle(BOB.publicKeyDigest), {
        deferCommit: true,
        settlementAddress: BOB.settlementAddress,
        store,
      });
      expect(withBob.status).toBe('opening');
      // The signing round is durable: the store now holds both signatures.
      expect(Object.keys((await store.getFactory(factory.factoryId))!.pendingSignatures).sort())
        .toEqual(['alice', 'bob']);
    });

    it('still refuses a same-sequence write that alters a collected signature or the terms', async () => {
      const store = createDurableFactoryStore(new MemoryStore(), VOLATILE);
      const factory = await factoryMidSigningRound();
      await store.saveFactory(factory);

      // Accumulation is append-only: rewriting an existing signature is a fork.
      await expect(store.saveFactory({
        ...factory,
        pendingSignatures: {
          ...factory.pendingSignatures,
          alice: new Uint8Array(64).fill(0x43),
        },
      })).rejects.toMatchObject({ code: 'write-failed' });

      // So is changing the terms at the opening sequence.
      await expect(store.saveFactory({
        ...factory,
        allocations: { alice: 0n, bob: 1000n, carol: 1000n },
      })).rejects.toMatchObject({ code: 'write-failed' });

      expect((await store.getFactory(factory.factoryId))?.allocations.alice).toBe(1000n);
    });
  });
});