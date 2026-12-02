/**
 * RFC-035 B1 — splice peer round-trip over the coordination transport.
 *
 * Uses mock WOTS (matching omnia-splice's own tests) with an injected verifier.
 */

import { sha3_256 } from '@totemsdk/core';
import { MAX_HASH } from '@totemsdk/txpow';
import {
  _resetChannelWatermarks,
  createOmniaCoordination,
  updateState,
  DefaultEltooPaymentProgram,
} from '@totemsdk/omnia';
import type {
  OmniaChannel,
  ChannelSigner,
  OmniaPeer,
  OmniaMessage,
  CoordinationContext,
  CoordinationStore,
} from '@totemsdk/omnia';
import type { WotsLeaseProvider } from '@totemsdk/wots-lease';
import { createSpliceCoordination } from '../coordination.js';
import type {
  SpliceCoordinationDeps,
  SpliceApproval,
  SpliceApprovalRequest,
} from '../coordination.js';
import { quiesceChannel, proposeSpliceIn, acceptSplice } from '../index.js';
import { SpliceProposalReplayError } from '../errors.js';
import type {
  SpliceLeaseProvider,
  SpliceProposal,
  SpliceAcceptance,
  QuiescedChannel,
  SplicedChannel,
} from '../index.js';

const PKD_ALICE = '0x' + 'aa'.repeat(32);
const PKD_BOB = '0x' + 'bb'.repeat(32);
const FUNDING_COIN_ID = '0x' + 'cc'.repeat(32);
const FUNDING_ADDRESS = '0x' + 'dd'.repeat(32);
const NEW_COIN_ID = '0x' + '11'.repeat(32);
const TOKEN_ID = '0x00';

function mockVerify(sig: Uint8Array, digest: Uint8Array, pkd: string): boolean {
  const expected = sha3_256(new Uint8Array([...Buffer.from(pkd.slice(2), 'hex'), ...digest]));
  return expected.length === sig.length && expected.every((b, i) => b === sig[i]);
}

function makeSigner(pkd: string): ChannelSigner {
  return {
    publicKeyDigest: pkd,
    async sign(payload: Uint8Array) {
      return sha3_256(new Uint8Array([...Buffer.from(pkd.slice(2), 'hex'), ...payload]));
    },
  };
}

function makeWotsLease(): WotsLeaseProvider {
  let c = 0;
  return {
    reserveKeyUse: jest.fn(async () => ({ reservationId: `r-${++c}`, indices: { l1: c, l2: 0, addressIndex: 0 }, expiresAt: Date.now() + 3_600_000 })),
    commitKeyUse: jest.fn(async () => {}),
    burnReservation: jest.fn(async () => {}),
    getLocalWatermark: async (treeId: string) => ({ treeId, addressCursor: 0, l1Cursor: 0, l2Cursor: 0, unavailableCount: 0, capacity: 4096 }),
    publishWatermark: async () => {},
    syncLeaseJournal: async () => ({ synced: true, conflicts: [] }),
    verifyLeaseCertificate: async () => true,
  } as unknown as WotsLeaseProvider;
}

function makeLeaseProvider(pkd: string): { lp: SpliceLeaseProvider; wotsLease: WotsLeaseProvider } {
  const wotsLease = makeWotsLease();
  return { lp: { signer: makeSigner(pkd), wotsLease }, wotsLease };
}

let _seq = 0;
function makeChannel(): OmniaChannel {
  const s = ++_seq;
  return {
    channelId: '0xab' + s.toString(16).padStart(62, '0'),
    fundingTxId: '0x' + 'ef'.repeat(32),
    fundingCoinId: FUNDING_COIN_ID,
    fundingScript: 'RETURN TRUE',
    programId: DefaultEltooPaymentProgram.id,
    programVersion: DefaultEltooPaymentProgram.version,
    fundingAddress: FUNDING_ADDRESS,
    tokenId: TOKEN_ID,
    tokenScale: 0,
    totalValue: 1000n,
    parties: [
      { partyId: 'alice', publicKeyDigest: PKD_ALICE, addressIndex: 0 },
      { partyId: 'bob', publicKeyDigest: PKD_BOB, addressIndex: 1 },
    ],
    balances: { alice: 600n, bob: 400n },
    pendingHTLCs: [],
    currentSequence: 5,
    latestState: null,
    stateLog: [],
    status: 'active',
    channelType: 'direct',
    createdAt: 1_000_000,
    updatedAt: 1_000_000,
  } as OmniaChannel;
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
  return {
    A: make('A', 'B'),
    B: make('B', 'A'),
    emit: (to: 'A' | 'B', m: OmniaMessage) => [...listeners[to]].forEach((l) => l(m)),
  };
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const tick = () => new Promise((r) => setTimeout(r, 10));

const SPLICE_COIN_ADDRESS = 'Mx' + 'dd'.repeat(20);

/** OMN-203/R2-SPL-8: the coordinator must be able to publish, and the witness
 * needs one coin/script proof pair per spending input (a splice-in spends two). */
const proofs = () => ({
  coinProofs: [new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4])],
  scriptProofs: [new Uint8Array([4, 5, 6]), new Uint8Array([4, 5, 7])],
});
const broadcast = async () => ({ txpowid: '0x' + '77'.repeat(32) });

function successorObserver(ch: OmniaChannel) {
  return {
    getCoins: async () => [{
      coinid: '0x' + '77'.repeat(32),
      amount: 1500,
      address: ch.fundingAddress,
      tokenid: '0x00',
      spent: false,
      created: '1',
    }],
    getTip: async () => ({ block: 100 }),
    getTransaction: async (txpowid: string) => ({
      txpowid,
      inputs: [{ coinId: ch.fundingCoinId }],
      outputs: [{
        coinId: '0x' + '77'.repeat(32),
        address: ch.fundingAddress,
        amount: '1500',
        tokenId: '0x00',
      }],
    }),
  };
}

/** A direct coordination context so a handler can be driven deterministically. */
function directContext(
  proposal: SpliceProposal,
  store: CoordinationStore,
  sent: Array<{ type: string; payload: unknown }>,
): CoordinationContext {
  return {
    peer: { pubkey: 'A' } as OmniaPeer,
    from: 'A',
    message: {
      type: 'SPLICE_PROPOSAL',
      channelId: proposal.channelId,
      correlationId: proposal.spliceId,
      nonce: 1,
      payload: proposal,
    },
    correlationId: proposal.spliceId,
    store,
    policy: { autoAccept: true, ttlMs: 60_000 },
    send: async (type: string, payload: unknown) => {
      sent.push({ type, payload });
    },
    sendTo: async () => {},
  } as unknown as CoordinationContext;
}

describe('splice coordination round-trip (RFC-035 B1)', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
  });

  it('finalizes and commits both leases on SPLICE_FINALIZED', async () => {
    const ch = makeChannel();
    const { A, B } = createLink();
    const alice = makeLeaseProvider(PKD_ALICE);
    const bob = makeLeaseProvider(PKD_BOB);

    let finalized: SplicedChannel | undefined;
    const aliceChannels = new Map<string, OmniaChannel | never>([[ch.channelId, ch]]);
    const bobChannels = new Map<string, OmniaChannel | never>([[ch.channelId, ch]]);

    const aliceSplice = createSpliceCoordination({
      channels: aliceChannels as never,
      leaseProvider: alice.lp,
      verifySignature: mockVerify,
      finalizeOptions: {
        mineDifficulty: MAX_HASH,
        verifySignature: mockVerify,
        broadcast,
        chainProvider: successorObserver(ch),
      },
      proofProvider: proofs,
      onFinalized: (s) => {
        finalized = s;
      },
    });
    const bobSplice = createSpliceCoordination({
      channels: bobChannels as never,
      leaseProvider: bob.lp,
      verifySignature: mockVerify,
      // R2-SPL-2: an acceptor needs the chain to observe the successor itself.
      chainProvider: successorObserver(ch),
      finalizeOptions: {
        mineDifficulty: MAX_HASH,
        verifySignature: mockVerify,
        broadcast,
      },
      proofProvider: proofs,
    });

    const aliceCoord = createOmniaCoordination({ policy: { autoAccept: true }, handlers: aliceSplice.handlers });
    const bobCoord = createOmniaCoordination({ policy: { autoAccept: true }, handlers: bobSplice.handlers });
    aliceCoord.bindPeer(A);
    bobCoord.bindPeer(B);

    await aliceSplice.propose(A, aliceCoord, ch, {
      type: 'in',
      additionalCoinId: NEW_COIN_ID,
      additionalAmount: 500n,
      additionalCoinAddress: SPLICE_COIN_ADDRESS,
    });

    await waitFor(() => finalized !== undefined);

    expect(finalized!.status).toBe('active');
    expect(finalized!.totalValue).toBe(1500n);
    // OMN-203: the coordination flow publishes the exact transaction.
    expect(finalized!.splicePublished).toBe(true);
    expect(finalized!.spliceTxHex).toMatch(/^[0-9a-f]+$/);
    // proposer commit (via finalizeSplice) + acceptor commit (via SPLICE_FINALIZED)
    expect(alice.wotsLease.commitKeyUse).toHaveBeenCalled();
    expect(bob.wotsLease.commitKeyUse).toHaveBeenCalled();
    expect(bob.wotsLease.burnReservation).not.toHaveBeenCalled();
  });

  it('the acceptor does not sign when approval is denied', async () => {
    const ch = makeChannel();
    const { A, B } = createLink();
    const alice = makeLeaseProvider(PKD_ALICE);
    const bob = makeLeaseProvider(PKD_BOB);

    let finalized: SplicedChannel | undefined;
    const aliceSplice = createSpliceCoordination({
      channels: new Map([[ch.channelId, ch]]) as never,
      leaseProvider: alice.lp,
      verifySignature: mockVerify,
      finalizeOptions: {
        mineDifficulty: MAX_HASH,
        verifySignature: mockVerify,
        broadcast,
        chainProvider: successorObserver(ch),
      },
      proofProvider: proofs,
      onFinalized: (s) => {
        finalized = s;
      },
    });
    const bobSplice = createSpliceCoordination({
      channels: new Map([[ch.channelId, ch]]) as never,
      leaseProvider: bob.lp,
      verifySignature: mockVerify,
      approval: async () => false,
    });
    const aliceCoord = createOmniaCoordination({ policy: { autoAccept: true }, handlers: aliceSplice.handlers });
    const bobCoord = createOmniaCoordination({ policy: {}, handlers: bobSplice.handlers });
    aliceCoord.bindPeer(A);
    bobCoord.bindPeer(B);

    await aliceSplice.propose(A, aliceCoord, ch, { type: 'in', additionalCoinId: NEW_COIN_ID, additionalAmount: 500n, additionalCoinAddress: SPLICE_COIN_ADDRESS });
    await tick();

    expect(finalized).toBeUndefined();
    expect(bob.wotsLease.commitKeyUse).not.toHaveBeenCalled();
  });

  it('rejects a proposal with a bad proposer signature (verify-before-sign)', async () => {
    const ch = makeChannel();
    const { B, emit } = createLink();
    const alice = makeLeaseProvider(PKD_ALICE);
    const bob = makeLeaseProvider(PKD_BOB);

    const bobSplice = createSpliceCoordination({
      channels: new Map([[ch.channelId, ch]]) as never,
      leaseProvider: bob.lp,
      verifySignature: mockVerify,
    });
    const bobCoord = createOmniaCoordination({ policy: { autoAccept: true }, handlers: bobSplice.handlers });
    bobCoord.bindPeer(B);

    const q = await quiesceChannel(ch, alice.lp);
    const bad = await proposeSpliceIn(q, NEW_COIN_ID, 500n, alice.lp, undefined, SPLICE_COIN_ADDRESS);
    bad.proposerSignature = new Uint8Array([9, 9, 9]);

    emit('B', { type: 'SPLICE_PROPOSAL', channelId: ch.channelId, correlationId: bad.spliceId, nonce: 1, payload: bad });
    await tick();

    expect(bob.wotsLease.reserveKeyUse).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// OMN-201 / OMN-203 — proposal replay dedupe and a publishable finalize path.
// ─────────────────────────────────────────────────────────────────────────────

describe('splice coordination replay and publish gating', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
  });

  async function quiescedProposal() {
    const alice = makeLeaseProvider(PKD_ALICE);
    const q = await quiesceChannel(makeChannel(), alice.lp);
    const proposal = await proposeSpliceIn(q, NEW_COIN_ID, 500n, alice.lp, undefined, SPLICE_COIN_ADDRESS);
    return { q, proposal };
  }

  function accepter(
    quiesced: QuiescedChannel,
    extra: Partial<Omit<SpliceCoordinationDeps, 'channels' | 'leaseProvider'>>,
  ) {
    const bob = makeLeaseProvider(PKD_BOB);
    const channels: Map<string, OmniaChannel | QuiescedChannel> = new Map([
      [quiesced.channelId, quiesced],
    ]);
    const splice = createSpliceCoordination({
      channels,
      leaseProvider: bob.lp,
      verifySignature: mockVerify,
      ...extra,
    });
    return { bob, splice };
  }

  it('OMN-201: N replays consume one leaf and resend the same acceptance', async () => {
    const { q, proposal } = await quiescedProposal();
    const store = createOmniaCoordination({}).store;
    const { bob, splice } = accepter(q, {
      finalizeOptions: { mineDifficulty: MAX_HASH, verifySignature: mockVerify, broadcast },
      proofProvider: proofs,
    });
    const sent: Array<{ type: string; payload: unknown }> = [];
    const handler = splice.handlers.SPLICE_PROPOSAL!;

    await handler(directContext(proposal, store, sent));
    expect(bob.wotsLease.reserveKeyUse).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.type).toBe('SPLICE_ACCEPT');
    const first = sent[0]!.payload as SpliceAcceptance;

    for (let i = 0; i < 3; i++) {
      await handler(directContext(proposal, store, sent));
    }

    expect(bob.wotsLease.reserveKeyUse).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(4);
    for (const message of sent) {
      expect(message.type).toBe('SPLICE_ACCEPT');
      expect(message.payload).toEqual(first);
    }
    expect(bob.wotsLease.burnReservation).not.toHaveBeenCalled();
  });

  it('OMN-201: rejects a different digest for an already accepted spliceId', async () => {
    const { q, proposal } = await quiescedProposal();
    const store = createOmniaCoordination({}).store;
    const { bob, splice } = accepter(q, {
      finalizeOptions: { mineDifficulty: MAX_HASH, verifySignature: mockVerify, broadcast },
      proofProvider: proofs,
    });
    const sent: Array<{ type: string; payload: unknown }> = [];
    const handler = splice.handlers.SPLICE_PROPOSAL!;

    await handler(directContext(proposal, store, sent));
    expect(bob.wotsLease.reserveKeyUse).toHaveBeenCalledTimes(1);

    const tampered: SpliceProposal = {
      ...proposal,
      spliceTxDraft: {
        ...proposal.spliceTxDraft,
        nextSequence: proposal.spliceTxDraft.nextSequence + 1,
      },
    };

    await expect(handler(directContext(tampered, store, sent)))
      .rejects.toThrow(SpliceProposalReplayError);
    expect(bob.wotsLease.reserveKeyUse).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
  });

  it('OMN-203: refuses to quiesce or sign when no broadcaster is configured', async () => {
    const ch = makeChannel();
    const alice = makeLeaseProvider(PKD_ALICE);
    const q = await quiesceChannel(ch, alice.lp);
    const proposal = await proposeSpliceIn(q, NEW_COIN_ID, 500n, alice.lp, undefined, SPLICE_COIN_ADDRESS);

    const store = createOmniaCoordination({}).store;
    const bob = makeLeaseProvider(PKD_BOB);
    const splice = createSpliceCoordination({
      channels: new Map([[ch.channelId, ch]]) as never,
      leaseProvider: bob.lp,
      verifySignature: mockVerify,
    });

    await expect(splice.handlers.SPLICE_PROPOSAL!(directContext(proposal, store, [])))
      .rejects.toThrow(/requires a broadcast function/);

    // Nothing was quiesced and no WOTS leaf was spent.
    expect(ch.status).toBe('active');
    expect(bob.wotsLease.reserveKeyUse).not.toHaveBeenCalled();
  });

  it('OMN-203: the proposer refuses to quiesce without a broadcaster', async () => {
    const ch = makeChannel();
    const alice = makeLeaseProvider(PKD_ALICE);
    const splice = createSpliceCoordination({
      channels: new Map([[ch.channelId, ch]]) as never,
      leaseProvider: alice.lp,
      verifySignature: mockVerify,
    });
    const { A } = createLink();
    const coordination = createOmniaCoordination({ policy: { autoAccept: true }, handlers: splice.handlers });
    coordination.bindPeer(A);

    await expect(splice.propose(A, coordination, ch, {
      type: 'in',
      additionalCoinId: NEW_COIN_ID,
      additionalAmount: 500n,
      additionalCoinAddress: SPLICE_COIN_ADDRESS,
    })).rejects.toThrow(/requires a broadcast function/);

    expect(ch.status).toBe('active');
    expect(alice.wotsLease.reserveKeyUse).not.toHaveBeenCalled();
  });

  it('OMN-203: refuses to quiesce before spending proofs are available', async () => {
    const ch = makeChannel();
    const alice = makeLeaseProvider(PKD_ALICE);
    const q = await quiesceChannel(ch, alice.lp);
    const proposal = await proposeSpliceIn(q, NEW_COIN_ID, 500n, alice.lp, undefined, SPLICE_COIN_ADDRESS);

    const store = createOmniaCoordination({}).store;
    const bob = makeLeaseProvider(PKD_BOB);
    const splice = createSpliceCoordination({
      channels: new Map([[ch.channelId, ch]]) as never,
      leaseProvider: bob.lp,
      verifySignature: mockVerify,
      finalizeOptions: { mineDifficulty: MAX_HASH, verifySignature: mockVerify, broadcast },
    });

    await expect(splice.handlers.SPLICE_PROPOSAL!(directContext(proposal, store, [])))
      .rejects.toThrow(/requires coin and script proofs/);

    expect(ch.status).toBe('active');
    expect(bob.wotsLease.reserveKeyUse).not.toHaveBeenCalled();
  });
});

describe('R2-SPL-1 quiesce rollback', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
  });

  it('re-opens on the signed quiesce state instead of bricking the channel', async () => {
    const ch = makeChannel();
    const alice = makeLeaseProvider(PKD_ALICE);
    // The proposer signs a quiesced copy; the acceptor still holds `active`.
    const q = await quiesceChannel(ch, alice.lp);
    const proposal = await proposeSpliceIn(q, NEW_COIN_ID, 500n, alice.lp, undefined, SPLICE_COIN_ADDRESS);

    const bob = makeLeaseProvider(PKD_BOB);
    // Quiescing reserves two leaves (update + pre-signed settlement); the
    // acceptance's reservation is the third and fails.
    let reservations = 0;
    const flaky: SpliceLeaseProvider = {
      signer: bob.lp.signer,
      wotsLease: {
        ...bob.wotsLease,
        reserveKeyUse: jest.fn(async (params: unknown) => {
          reservations += 1;
          if (reservations === 3) throw new Error('lease unavailable');
          return (bob.wotsLease.reserveKeyUse as jest.Mock)(params);
        }),
      } as unknown as WotsLeaseProvider,
    };

    const channels = new Map<string, OmniaChannel | QuiescedChannel>([[ch.channelId, ch]]);
    const splice = createSpliceCoordination({
      channels,
      leaseProvider: flaky,
      verifySignature: mockVerify,
      requireBroadcast: false,
    });

    await expect(
      splice.handlers.SPLICE_PROPOSAL!(directContext(proposal, createOmniaCoordination({}).store, [])),
    ).rejects.toThrow(/lease unavailable/);

    // The quiesce had already signed state sequence+1; restoring the old object
    // would leave that sequence signed-but-unusable.
    const reopened = channels.get(ch.channelId) as OmniaChannel;
    expect(reopened.status).toBe('active');
    expect(reopened.currentSequence).toBe(ch.currentSequence + 1);

    // The channel still works: the next update signs a *new* sequence.
    const { signedState } = await updateState(
      reopened,
      { newBalances: { alice: 550n, bob: 450n } },
      bob.wotsLease,
      bob.lp.signer,
    );
    expect(signedState.sequence).toBe(ch.currentSequence + 2);
  });
});

describe('R2-SPL-7 per-channel splice lock', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
  });

  it('serialises two different splices on the same channel', async () => {
    const ch = makeChannel();
    const alice = makeLeaseProvider(PKD_ALICE);
    const q = await quiesceChannel(ch, alice.lp);
    const proposalA = await proposeSpliceIn(q, NEW_COIN_ID, 500n, alice.lp, undefined, SPLICE_COIN_ADDRESS);
    const proposalB = await proposeSpliceIn(q, NEW_COIN_ID, 400n, alice.lp, undefined, SPLICE_COIN_ADDRESS);
    expect(proposalA.spliceId).not.toBe(proposalB.spliceId);

    const bob = makeLeaseProvider(PKD_BOB);
    let approvals = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const splice = createSpliceCoordination({
      channels: new Map<string, OmniaChannel | QuiescedChannel>([[ch.channelId, ch]]),
      leaseProvider: bob.lp,
      verifySignature: mockVerify,
      requireBroadcast: false,
      approval: async () => {
        approvals += 1;
        await gate;
        return true;
      },
    });
    const store = createOmniaCoordination({}).store;

    // Manual approval so we can see which handler reaches it first.
    const context = (proposal: SpliceProposal) => ({
      ...directContext(proposal, store, []),
      policy: { autoAccept: false, ttlMs: 60_000 },
    });
    const a = splice.handlers.SPLICE_PROPOSAL!(context(proposalA));
    const b = splice.handlers.SPLICE_PROPOSAL!(context(proposalB));
    await new Promise((resolve) => setTimeout(resolve, 20));

    // A holds the channel lock; B must not reach its approval until A is done.
    expect(approvals).toBe(1);

    release();
    await Promise.allSettled([a, b]);
  });

  it('serialises the proposer-side finalize per channel (one publication)', async () => {
    // R2-SPL-7: the accept path also mutates the channel object. Two accepted
    // splices for one channel used to pass the quiesce gate on the same
    // predecessor snapshot and both publish; the second then overwrote the
    // first's successor.
    const ch = makeChannel();
    const alice = makeLeaseProvider(PKD_ALICE);
    const q = await quiesceChannel(ch, alice.lp);
    const proposalA = await proposeSpliceIn(q, NEW_COIN_ID, 500n, alice.lp, undefined, SPLICE_COIN_ADDRESS);
    const proposalB = await proposeSpliceIn(q, NEW_COIN_ID, 400n, alice.lp, undefined, SPLICE_COIN_ADDRESS);

    const bob = makeLeaseProvider(PKD_BOB);
    const acceptanceA = await acceptSplice(q, proposalA, bob.lp, { verifySignature: mockVerify });
    const acceptanceB = await acceptSplice(q, proposalB, bob.lp, { verifySignature: mockVerify });

    let broadcasts = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const broadcast = jest.fn(async () => {
      broadcasts += 1;
      await gate;
      return { txpowid: '0x' + '77'.repeat(32) };
    });

    const channels = new Map<string, OmniaChannel | QuiescedChannel>([[q.channelId, q]]);
    const splice = createSpliceCoordination({
      channels,
      leaseProvider: alice.lp,
      verifySignature: mockVerify,
      finalizeOptions: {
        mineDifficulty: MAX_HASH,
        verifySignature: mockVerify,
        broadcast,
        chainProvider: successorObserver(ch),
      },
      proofProvider: proofs,
    });
    const store = createOmniaCoordination({}).store;
    await store.putProposal({
      correlationId: proposalA.spliceId,
      kind: 'SPLICE_PROPOSAL',
      channelId: q.channelId,
      payload: proposalA,
      state: 'pending',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      peers: [],
    });
    await store.putProposal({
      correlationId: proposalB.spliceId,
      kind: 'SPLICE_PROPOSAL',
      channelId: q.channelId,
      payload: proposalB,
      state: 'pending',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      peers: [],
    });

    const acceptContext = (acceptance: SpliceAcceptance): CoordinationContext => ({
      ...directContext(proposalA, store, []),
      correlationId: acceptance.spliceId,
      message: {
        type: 'SPLICE_ACCEPT',
        channelId: q.channelId,
        correlationId: acceptance.spliceId,
        nonce: 2,
        payload: acceptance,
      },
    } as CoordinationContext);

    const first = splice.handlers.SPLICE_ACCEPT!(acceptContext(acceptanceA));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = splice.handlers.SPLICE_ACCEPT!(acceptContext(acceptanceB));
    await new Promise((resolve) => setTimeout(resolve, 200));

    // Without the lock the second finalize reaches broadcast while the first is
    // still gated, i.e. two transactions for one predecessor coin.
    expect(broadcasts).toBe(1);

    release();
    const [firstResult, secondResult] = await Promise.allSettled([first, second]);
    expect(firstResult.status).toBe('fulfilled');
    // The second no longer sees a quiesced channel: it must refuse, not publish.
    expect(secondResult.status).toBe('rejected');
    expect(broadcasts).toBe(1);
    expect((channels.get(q.channelId) as OmniaChannel).status).not.toBe('spliced');
  });

  // CONC-9 / R2-SPL-7: two concurrent *proposals* for one channel. The mutex is
  // per channel (not per spliceId), so the deliveries serialise; the in-flight
  // guard then refuses the second before it quiesces or signs. Without it both
  // acceptances would be co-signed against the same predecessor coin and the
  // later finalize would overwrite the earlier successor.
  it('refuses a second concurrent proposal for one channel (one acceptance)', async () => {
    const ch = makeChannel();
    const alice = makeLeaseProvider(PKD_ALICE);
    const q = await quiesceChannel(ch, alice.lp);
    // Both proposals name the same predecessor snapshot (and therefore the same
    // channel coin); different amounts make them distinct splices.
    const proposalA = await proposeSpliceIn(
      q, NEW_COIN_ID, 500n, alice.lp, { alice: 1400n, bob: 100n }, SPLICE_COIN_ADDRESS,
    );
    const proposalB = await proposeSpliceIn(
      q, NEW_COIN_ID, 300n, alice.lp, { alice: 1200n, bob: 100n }, SPLICE_COIN_ADDRESS,
    );
    expect(proposalA.spliceId).not.toBe(proposalB.spliceId);
    expect(proposalA.spliceTxDraft.inputs[0]!.coinId)
      .toBe(proposalB.spliceTxDraft.inputs[0]!.coinId);

    const bob = makeLeaseProvider(PKD_BOB);
    let approvals = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const channels = new Map<string, OmniaChannel | QuiescedChannel>([[ch.channelId, ch]]);
    const splice = createSpliceCoordination({
      channels,
      leaseProvider: bob.lp,
      verifySignature: mockVerify,
      requireBroadcast: false,
      approval: async () => {
        approvals += 1;
        // Hold the first decision open so the loser's progress is observable.
        if (approvals === 1) await gate;
        return true;
      },
    });
    const store = createOmniaCoordination({}).store;
    const sent: Array<{ type: string; payload: unknown }> = [];
    const context = (proposal: SpliceProposal) => directContext(proposal, store, sent);

    const first = splice.handlers.SPLICE_PROPOSAL!(context(proposalA));
    const second = splice.handlers.SPLICE_PROPOSAL!(context(proposalB));
    await new Promise((resolve) => setTimeout(resolve, 20));

    // The first holds the channel lock; the second must not even reach consent.
    expect(approvals).toBe(1);

    release();
    const results = await Promise.allSettled([first, second]);

    // Exactly one splice was accepted; the other failed closed.
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')!;
    expect(String(refused.reason)).toMatch(/in flight/);
    expect(approvals).toBe(1);

    const acceptCalls = (bob.wotsLease.reserveKeyUse as jest.Mock).mock.calls
      .filter(([params]) => (params as { purpose?: string }).purpose === 'omnia-splice-accept');
    expect(acceptCalls).toHaveLength(1);
    expect(sent.filter((message) => message.type === 'SPLICE_ACCEPT')).toHaveLength(1);

    // Only the winning splice has an acceptance; the channel was quiesced once
    // (sequence advanced exactly once) and is coherent, not double-quiesced.
    const acceptances = (await store.listAcceptances(proposalA.spliceId)).length
      + (await store.listAcceptances(proposalB.spliceId)).length;
    expect(acceptances).toBe(1);
    const settled = channels.get(ch.channelId) as QuiescedChannel;
    expect(settled.status).toBe('quiesced');
    expect(settled.currentSequence).toBe(ch.currentSequence + 1);
    expect(settled.balances).toEqual(ch.balances);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-SPL-5 — autoAccept is not consent to an economic reduction.
//
// The acceptor used to synthesise a no-op `authorize` callback whenever the
// local balance fell, so `policy.autoAccept` (plus the acceptor's own callback)
// satisfied OMN-157: a peer could move any part of the local balance to itself.
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-SPL-5 autoAccept does not authorize a balance reduction', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
  });

  async function reducingProposal() {
    const alice = makeLeaseProvider(PKD_ALICE);
    const q = await quiesceChannel(makeChannel(), alice.lp);
    // Bob holds 400; the proposal leaves him 100 and gives the rest to alice.
    const proposal = await proposeSpliceIn(
      q,
      NEW_COIN_ID,
      500n,
      alice.lp,
      { alice: 1400n, bob: 100n },
      SPLICE_COIN_ADDRESS,
    );
    return { q, proposal };
  }

  it('refuses to sign a reduction under autoAccept with no approval callback', async () => {
    const { q, proposal } = await reducingProposal();
    const bob = makeLeaseProvider(PKD_BOB);
    const channels = new Map<string, OmniaChannel | QuiescedChannel>([[q.channelId, q]]);
    const splice = createSpliceCoordination({
      channels,
      leaseProvider: bob.lp,
      verifySignature: mockVerify,
      requireBroadcast: false,
    });

    const sent: Array<{ type: string; payload: unknown }> = [];
    const ctx = { ...directContext(proposal, createOmniaCoordination({}).store, sent) };

    // autoAccept is true in `directContext`, and there is no approval callback.
    await expect(splice.handlers.SPLICE_PROPOSAL!(ctx))
      .rejects.toThrow(/reduces the local balance/);

    expect(bob.wotsLease.reserveKeyUse).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
    expect((channels.get(q.channelId) as OmniaChannel).status).toBe('quiesced');
  });

  it('signs the reduction once an approval decision is recorded', async () => {
    const { q, proposal } = await reducingProposal();
    const bob = makeLeaseProvider(PKD_BOB);
    const requests: Array<Record<string, unknown>> = [];
    const splice = createSpliceCoordination({
      channels: new Map<string, OmniaChannel | QuiescedChannel>([[q.channelId, q]]),
      leaseProvider: bob.lp,
      verifySignature: mockVerify,
      requireBroadcast: false,
      approval: async (request) => {
        requests.push(request as unknown as Record<string, unknown>);
        return true;
      },
    });

    const sent: Array<{ type: string; payload: unknown }> = [];
    await splice.handlers.SPLICE_PROPOSAL!(directContext(proposal, createOmniaCoordination({}).store, sent));

    // The decision is presented with the numbers it would cost us.
    expect(requests).toHaveLength(1);
    expect(requests[0]!.localPartyId).toBe('bob');
    expect(requests[0]!.localBalanceBefore).toBe(400n);
    expect(requests[0]!.localBalanceAfter).toBe(100n);
    expect(sent[0]!.type).toBe('SPLICE_ACCEPT');
    expect(bob.wotsLease.reserveKeyUse).toHaveBeenCalledTimes(1);
  });

  it('still auto-accepts a splice that does not reduce the local balance', async () => {
    const alice = makeLeaseProvider(PKD_ALICE);
    const q = await quiesceChannel(makeChannel(), alice.lp);
    // Bob 400 -> 600: no reduction, no approval needed (the routine path).
    const proposal = await proposeSpliceIn(q, NEW_COIN_ID, 500n, alice.lp, undefined, SPLICE_COIN_ADDRESS);
    expect(proposal.params.newBalances.bob!).toBeGreaterThan(400n);

    const bob = makeLeaseProvider(PKD_BOB);
    const splice = createSpliceCoordination({
      channels: new Map<string, OmniaChannel | QuiescedChannel>([[q.channelId, q]]),
      leaseProvider: bob.lp,
      verifySignature: mockVerify,
      requireBroadcast: false,
      approval: async () => {
        throw new Error('approval must not be consulted for a non-reducing splice');
      },
    });

    const sent: Array<{ type: string; payload: unknown }> = [];
    await splice.handlers.SPLICE_PROPOSAL!(directContext(proposal, createOmniaCoordination({}).store, sent));
    expect(sent[0]!.type).toBe('SPLICE_ACCEPT');
    expect(bob.wotsLease.reserveKeyUse).toHaveBeenCalledTimes(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// AUTH-9 / R2-SPL-5 — the *accept* branch needs a real authorisation.
//
// The deny branch is covered above (and end-to-end by
// `createWalletCoordination > does not sign when approval is denied`). What was
// missing is proof that a reduction is only signed after the approval callback
// actually decides on the movement it is shown, and that a callback which
// authorises nothing (a no-op, or a truthy non-decision) cannot move the
// acceptor's balance. Both would go red if the approval gate were dropped for
// an auto-accepting policy.
// ─────────────────────────────────────────────────────────────────────────────

describe('AUTH-9 splice acceptance requires an explicit authorisation (R2-SPL-5)', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
  });

  async function reducingProposal() {
    const alice = makeLeaseProvider(PKD_ALICE);
    const q = await quiesceChannel(makeChannel(), alice.lp);
    // Bob holds 400; the proposal leaves him 100 and gives the rest to alice.
    const proposal = await proposeSpliceIn(
      q,
      NEW_COIN_ID,
      500n,
      alice.lp,
      { alice: 1400n, bob: 100n },
      SPLICE_COIN_ADDRESS,
    );
    return { q, proposal };
  }

  const acceptReservations = (lease: { wotsLease: WotsLeaseProvider }): number =>
    (lease.wotsLease.reserveKeyUse as jest.Mock).mock.calls
      .filter(([params]) => (params as { purpose?: string } | undefined)?.purpose === 'omnia-splice-accept')
      .length;

  it('accepts a local balance reduction only when the approval authorises that movement', async () => {
    const { q, proposal } = await reducingProposal();
    const bob = makeLeaseProvider(PKD_BOB);
    const requests: SpliceApprovalRequest[] = [];
    const splice = createSpliceCoordination({
      channels: new Map<string, OmniaChannel | QuiescedChannel>([[q.channelId, q]]),
      leaseProvider: bob.lp,
      verifySignature: mockVerify,
      requireBroadcast: false,
      // A real decision, taken from the numbers the request names. A callback
      // that cannot see the movement (or is not consulted) cannot return true.
      approval: async (request) => {
        requests.push(request);
        return request.localPartyId === 'bob'
          && request.localBalanceBefore === 400n
          && request.localBalanceAfter === 100n;
      },
    });

    const sent: Array<{ type: string; payload: unknown }> = [];
    // `directContext` carries policy.autoAccept = true: the reduction alone must
    // force the approval round-trip.
    await splice.handlers.SPLICE_PROPOSAL!(
      directContext(proposal, createOmniaCoordination({}).store, sent),
    );

    expect(requests).toHaveLength(1);
    expect(requests[0]!.channelId).toBe(q.channelId);
    expect(requests[0]!.spliceId).toBe(proposal.spliceId);
    expect(requests[0]!.proposer).toBe(PKD_ALICE);
    expect(requests[0]!.localPartyId).toBe('bob');
    expect(requests[0]!.localBalanceBefore).toBe(400n);
    expect(requests[0]!.localBalanceAfter).toBe(100n);
    expect(requests[0]!.params).toEqual(proposal.params);

    // Accepted only after that decision: one acceptance, one leaf.
    expect(sent).toHaveLength(1);
    expect(sent[0]!.type).toBe('SPLICE_ACCEPT');
    expect((sent[0]!.payload as SpliceAcceptance).spliceId).toBe(proposal.spliceId);
    expect(acceptReservations(bob)).toBe(1);
  });

  it('refuses a local balance reduction when the approval callback authorises nothing', async () => {
    const { q, proposal } = await reducingProposal();

    // Neither callback names a decision: the first returns nothing, the second
    // returns a truthy value that is not an explicit `true`. Both are no-ops
    // with respect to the movement, so neither may move the local balance.
    const noops: Array<() => Promise<unknown>> = [
      async () => undefined,
      async () => ({ approved: true }),
    ];

    for (const noop of noops) {
      const bob = makeLeaseProvider(PKD_BOB);
      const splice = createSpliceCoordination({
        channels: new Map<string, OmniaChannel | QuiescedChannel>([[q.channelId, q]]),
        leaseProvider: bob.lp,
        verifySignature: mockVerify,
        requireBroadcast: false,
        approval: noop as unknown as SpliceApproval,
      });

      const sent: Array<{ type: string; payload: unknown }> = [];
      await expect(
        splice.handlers.SPLICE_PROPOSAL!(
          directContext(proposal, createOmniaCoordination({}).store, sent),
        ),
      ).rejects.toThrow(/explicit approval|approval required/i);

      expect(sent).toHaveLength(0);
      expect(acceptReservations(bob)).toBe(0);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-SPL-2 — the acceptor must observe and store the on-chain successor itself.
// A SPLICE_FINALIZED message is a claim: the peer names a transaction, never the
// successor coin, so only chain observation can bind the live channel coin.
// ─────────────────────────────────────────────────────────────────────────────

const SPLICE_TX_ID = '0x' + '77'.repeat(32);
// Deliberately different from the tx id: a stored coin id equal to txId-0 or to
// the tx id itself would show the acceptor never observed anything.
const SUCCESSOR_COIN_ID = '0x' + '99'.repeat(32);

/** Chain fake that reports a confirmed successor of the splice transaction. */
function observingChain(predecessorCoinId: string) {
  return {
    getCoins: jest.fn(async () => [{
      coinid: SUCCESSOR_COIN_ID,
      amount: 1500,
      address: FUNDING_ADDRESS,
      tokenid: TOKEN_ID,
      spent: false,
      created: '1',
    }]),
    getTip: jest.fn(async () => ({ block: 100 })),
    getTransaction: jest.fn(async (txpowid: string) => ({
      txpowid,
      inputs: [{ coinId: predecessorCoinId }],
      outputs: [{
        coinId: SUCCESSOR_COIN_ID,
        address: FUNDING_ADDRESS,
        amount: '1500',
        tokenId: TOKEN_ID,
      }],
    })),
  };
}

/** Context for a SPLICE_FINALIZED delivered to the accepting peer. */
function finalizedContext(
  proposal: SpliceProposal,
  payload: Record<string, unknown>,
  store: CoordinationStore,
): CoordinationContext {
  return {
    ...directContext(proposal, store, []),
    message: {
      type: 'SPLICE_FINALIZED',
      channelId: proposal.channelId,
      correlationId: proposal.spliceId,
      nonce: 2,
      payload,
    },
  } as CoordinationContext;
}

/** An acceptor that has already answered SPLICE_PROPOSAL for one splice. */
async function acceptedSplice(extra: Partial<SpliceCoordinationDeps> = {}) {
  const alice = makeLeaseProvider(PKD_ALICE);
  const q = await quiesceChannel(makeChannel(), alice.lp);
  const proposal = await proposeSpliceIn(q, NEW_COIN_ID, 500n, alice.lp, undefined, SPLICE_COIN_ADDRESS);
  const bob = makeLeaseProvider(PKD_BOB);
  const channels = new Map<string, OmniaChannel | QuiescedChannel>([[q.channelId, q]]);
  const splice = createSpliceCoordination({
    channels,
    leaseProvider: bob.lp,
    verifySignature: mockVerify,
    finalizeOptions: { mineDifficulty: MAX_HASH, verifySignature: mockVerify, broadcast },
    proofProvider: proofs,
    ...extra,
  });
  const store = createOmniaCoordination({}).store;
  await splice.handlers.SPLICE_PROPOSAL!(directContext(proposal, store, []));
  return { bob, splice, channels, store, proposal };
}

describe('R2-SPL-2 acceptor successor observation', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
  });

  it('stores the successor it observed and still commits the acceptor leaf', async () => {
    const chain = observingChain(FUNDING_COIN_ID);
    const { bob, splice, channels, store, proposal } = await acceptedSplice({ chainProvider: chain });

    await splice.handlers.SPLICE_FINALIZED!(finalizedContext(proposal, {
      spliceId: proposal.spliceId,
      channelId: proposal.channelId,
      txId: SPLICE_TX_ID,
    }, store));

    // The acceptor consulted the chain itself instead of trusting the claim.
    expect(chain.getCoins).toHaveBeenCalled();
    const successor = channels.get(proposal.channelId) as OmniaChannel & { spliceFundingCoinId?: string };
    expect(successor.fundingCoinId).toBe(SUCCESSOR_COIN_ID);
    expect(successor.latestCoinId).toBe(SUCCESSOR_COIN_ID);
    expect(successor.spliceFundingCoinId).toBe(SUCCESSOR_COIN_ID);
    expect(successor.status).toBe('active');
    // Committing the acceptor's own lease must still happen.
    expect(bob.wotsLease.commitKeyUse).toHaveBeenCalled();
  });

  it('leaves the channel funding_pending when the successor is not yet confirmed', async () => {
    const chain = observingChain(FUNDING_COIN_ID);
    // Same coin, but created above the tip: zero confirmations.
    chain.getCoins.mockResolvedValueOnce([{
      coinid: SUCCESSOR_COIN_ID,
      amount: 1500,
      address: FUNDING_ADDRESS,
      tokenid: TOKEN_ID,
      spent: false,
      created: '120',
    }]);
    const { splice, channels, store, proposal } = await acceptedSplice({
      chainProvider: chain,
      successorTimeoutMs: 0,
    });

    await splice.handlers.SPLICE_FINALIZED!(finalizedContext(proposal, {
      spliceId: proposal.spliceId,
      channelId: proposal.channelId,
      txId: SPLICE_TX_ID,
    }, store));

    const successor = channels.get(proposal.channelId) as OmniaChannel;
    // The observed coin is recorded, but an unconfirmed coin must not activate.
    expect(successor.fundingCoinId).toBe(SUCCESSOR_COIN_ID);
    expect(successor.status).toBe('funding_pending');
  });

  it('fails closed and leaves the channel unchanged without a chain provider', async () => {
    const { bob, splice, channels, store, proposal } = await acceptedSplice();

    await expect(splice.handlers.SPLICE_FINALIZED!(finalizedContext(proposal, {
      spliceId: proposal.spliceId,
      channelId: proposal.channelId,
      txId: SPLICE_TX_ID,
    }, store))).rejects.toThrow(/chain provider/);

    const unchanged = channels.get(proposal.channelId) as OmniaChannel;
    expect(unchanged.status).toBe('quiesced');
    expect(unchanged.fundingCoinId).toBe(FUNDING_COIN_ID);
    expect(bob.wotsLease.commitKeyUse).not.toHaveBeenCalled();
  });

  it('rejects a claim for a different channel before observing anything', async () => {
    const chain = observingChain(FUNDING_COIN_ID);
    const { splice, store, proposal } = await acceptedSplice({ chainProvider: chain });

    await expect(splice.handlers.SPLICE_FINALIZED!(finalizedContext(proposal, {
      spliceId: proposal.spliceId,
      channelId: '0xdead',
      txId: SPLICE_TX_ID,
    }, store))).rejects.toThrow(/does not match the accepted channel/);

    expect(chain.getCoins).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-SPL-8 — the OMN-203 publishability gate must count inputs.
//
// A splice witness carries one coin proof and one script proof per spending
// input. A splice-in spends the channel coin *and* the added coin, but the gate
// only checked `length > 0`, so one proof pair passed and both parties signed a
// transaction the network can never validate.
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-SPL-8 publishability gate covers every input', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
  });

  it('refuses one proof pair for a two-input splice before quiescing', async () => {
    const alice = makeLeaseProvider(PKD_ALICE);
    const q = await quiesceChannel(makeChannel(), alice.lp);
    const proposal = await proposeSpliceIn(q, NEW_COIN_ID, 500n, alice.lp, undefined, SPLICE_COIN_ADDRESS);
    // The splice spends the channel coin and the added coin.
    expect(proposal.spliceTxDraft.inputs).toHaveLength(2);

    const bob = makeLeaseProvider(PKD_BOB);
    const splice = createSpliceCoordination({
      channels: new Map<string, OmniaChannel | QuiescedChannel>([[q.channelId, q]]),
      leaseProvider: bob.lp,
      verifySignature: mockVerify,
      finalizeOptions: { mineDifficulty: MAX_HASH, verifySignature: mockVerify, broadcast },
      proofProvider: () => ({
        coinProofs: [new Uint8Array([1, 2, 3])],
        scriptProofs: [new Uint8Array([4, 5, 6])],
      }),
    });

    await expect(
      splice.handlers.SPLICE_PROPOSAL!(directContext(proposal, createOmniaCoordination({}).store, [])),
    ).rejects.toThrow(/every spending input/);

    // Nothing was signed for a splice this peer cannot publish.
    expect(bob.wotsLease.reserveKeyUse).not.toHaveBeenCalled();
  });

  it('still accepts one pair for a one-input splice-out', async () => {
    const alice = makeLeaseProvider(PKD_ALICE);
    const q = await quiesceChannel(makeChannel(), alice.lp);
    const { proposeSpliceOut } = await import('../index.js');
    const proposal = await proposeSpliceOut(q, 200n, SPLICE_COIN_ADDRESS, alice.lp, { alice: 400n, bob: 400n });
    expect(proposal.spliceTxDraft.inputs).toHaveLength(1);

    const bob = makeLeaseProvider(PKD_BOB);
    const splice = createSpliceCoordination({
      channels: new Map<string, OmniaChannel | QuiescedChannel>([[q.channelId, q]]),
      leaseProvider: bob.lp,
      verifySignature: mockVerify,
      finalizeOptions: { mineDifficulty: MAX_HASH, verifySignature: mockVerify, broadcast },
      proofProvider: () => ({
        coinProofs: [new Uint8Array([1, 2, 3])],
        scriptProofs: [new Uint8Array([4, 5, 6])],
      }),
    });

    const sent: Array<{ type: string; payload: unknown }> = [];
    await splice.handlers.SPLICE_PROPOSAL!(directContext(proposal, createOmniaCoordination({}).store, sent));
    expect(sent[0]!.type).toBe('SPLICE_ACCEPT');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-SPL-9 — post-sign failures must release the attempt.
//
// Quiescing and co-signing spend WOTS leaves and leave the channel `quiesced`.
// A failure in the acceptance journal or in the transport used to skip every
// cleanup path: the reservation stayed open (never committed or burned) and the
// channel was left quiesced with nothing recording what it was waiting for.
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-SPL-9 post-sign failures release the attempt', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
  });

  async function proposalFor(channel: OmniaChannel) {
    const alice = makeLeaseProvider(PKD_ALICE);
    const q = await quiesceChannel(channel, alice.lp);
    const proposal = await proposeSpliceIn(q, NEW_COIN_ID, 500n, alice.lp, undefined, SPLICE_COIN_ADDRESS);
    return { q, proposal };
  }

  it('burns the acceptance leaf and re-opens the channel when the journal fails', async () => {
    const ch = makeChannel();
    const { q, proposal } = await proposalFor(ch);
    const bob = makeLeaseProvider(PKD_BOB);
    // The acceptor holds its own *active* copy, so the handler quiesces it.
    const channels = new Map<string, OmniaChannel | QuiescedChannel>([[ch.channelId, ch]]);
    const splice = createSpliceCoordination({
      channels,
      leaseProvider: bob.lp,
      verifySignature: mockVerify,
      requireBroadcast: false,
    });
    const store = createOmniaCoordination({}).store;
    const faultyStore: CoordinationStore = {
      ...store,
      recordAcceptance: async () => {
        throw new Error('journal unavailable');
      },
    };

    await expect(
      splice.handlers.SPLICE_PROPOSAL!(directContext(proposal, faultyStore, [])),
    ).rejects.toThrow(/journal unavailable/);

    // The leaf was spent on an acceptance nothing durable refers to.
    expect(bob.wotsLease.burnReservation).toHaveBeenCalledTimes(1);
    expect((bob.wotsLease.burnReservation as jest.Mock).mock.calls[0]![1])
      .toBe('splice-acceptance-not-recorded');

    // The channel is not stranded quiesced: it re-opens on the signed quiesce
    // state (R2-SPL-1) and the next update signs a *new* sequence.
    const reopened = channels.get(ch.channelId) as OmniaChannel;
    expect(reopened.status).toBe('active');
    expect(reopened.currentSequence).toBe(ch.currentSequence + 1);
    const { signedState } = await updateState(
      reopened,
      { newBalances: { alice: 550n, bob: 450n } },
      bob.wotsLease,
      bob.lp.signer,
    );
    expect(signedState.sequence).toBe(ch.currentSequence + 2);
    expect(q.status).toBe('quiesced');
  });

  it('recovers an undelivered acceptance from the store on SPLICE_FINALIZED', async () => {
    const ch = makeChannel();
    const { q, proposal } = await proposalFor(ch);
    const bob = makeLeaseProvider(PKD_BOB);
    const channels = new Map<string, OmniaChannel | QuiescedChannel>([[q.channelId, q]]);
    const store = createOmniaCoordination({}).store;

    const first = createSpliceCoordination({
      channels,
      leaseProvider: bob.lp,
      verifySignature: mockVerify,
      finalizeOptions: { mineDifficulty: MAX_HASH, verifySignature: mockVerify, broadcast },
      proofProvider: proofs,
    });

    // The transport dies *after* the acceptance was journaled.
    const undeliverable = {
      ...directContext(proposal, store, []),
      send: async () => {
        throw new Error('transport down');
      },
    } as CoordinationContext;
    await expect(first.handlers.SPLICE_PROPOSAL!(undeliverable)).rejects.toThrow(/transport down/);

    // R2-SPL-9: the acceptance is durable and still deliverable, so the leaf is
    // bound to that record — burning it here would make the resend unusable.
    expect(bob.wotsLease.burnReservation).not.toHaveBeenCalled();

    // A restart loses the in-memory attempt; the journaled acceptance is the
    // recovery path, exactly as for a peer retry.
    await store.putProposal({
      correlationId: proposal.spliceId,
      kind: 'SPLICE_PROPOSAL',
      channelId: proposal.channelId,
      payload: proposal,
      state: 'pending',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      peers: [],
    });
    const restarted = createSpliceCoordination({
      channels,
      leaseProvider: bob.lp,
      verifySignature: mockVerify,
      chainProvider: observingChain(FUNDING_COIN_ID),
    });

    await restarted.handlers.SPLICE_FINALIZED!(finalizedContext(proposal, {
      spliceId: proposal.spliceId,
      channelId: proposal.channelId,
      txId: SPLICE_TX_ID,
    }, store));

    const successor = channels.get(proposal.channelId) as OmniaChannel & { spliceFundingCoinId?: string };
    expect(successor.status).toBe('active');
    expect(successor.fundingCoinId).toBe(SUCCESSOR_COIN_ID);
    expect(successor.totalValue).toBe(1500n);
    expect(bob.wotsLease.commitKeyUse).toHaveBeenCalledTimes(1);
  });
});
