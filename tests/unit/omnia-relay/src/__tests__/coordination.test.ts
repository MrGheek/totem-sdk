/**
 * RFC-035 B5 — wallet coordination composition (createWalletCoordination).
 * Two-peer splice round-trip driven through the composed helper.
 */

import { sha3_256 } from '@totemsdk/core';
import { MAX_HASH } from '@totemsdk/txpow';
import { _resetChannelWatermarks, createMemoryCoordinationStore, DefaultEltooPaymentProgram } from '@totemsdk/omnia';
import type { ChannelSigner, OmniaChannel, OmniaPeer, OmniaMessage } from '@totemsdk/omnia';
import type { WotsLeaseProvider } from '@totemsdk/wots-lease';
import { createWalletCoordination } from '../coordination.js';
import type { SpliceLeaseProvider, SplicedChannel } from '@totemsdk/omnia-splice';

const PKD_ALICE = '0x' + 'aa'.repeat(32);
const PKD_BOB = '0x' + 'bb'.repeat(32);
const NEW_COIN_ID = '0x' + '11'.repeat(32);

function mockVerify(sig: Uint8Array, digest: Uint8Array, pkd: string): boolean {
  const expected = sha3_256(new Uint8Array([...Buffer.from(pkd.slice(2), 'hex'), ...digest]));
  return expected.length === sig.length && expected.every((b, i) => b === sig[i]);
}

function makeSigner(pkd: string): ChannelSigner {
  return { publicKeyDigest: pkd, async sign(payload) { return sha3_256(new Uint8Array([...Buffer.from(pkd.slice(2), 'hex'), ...payload])); } };
}

function makeLease(): WotsLeaseProvider {
  let c = 0;
  return {
    reserveKeyUse: jest.fn(async () => ({ reservationId: `r-${++c}`, indices: { addressIndex: 0, l1: c, l2: 0 }, expiresAt: Date.now() + 3_600_000 })),
    commitKeyUse: jest.fn(async () => {}),
    burnReservation: jest.fn(async () => {}),
    getLocalWatermark: async (treeId: string) => ({ treeId, addressCursor: 0, l1Cursor: 0, l2Cursor: 0, unavailableCount: 0, capacity: 4096 }),
    publishWatermark: async () => {},
    syncLeaseJournal: async () => ({ synced: true, conflicts: [] }),
    verifyLeaseCertificate: async () => true,
  } as unknown as WotsLeaseProvider;
}

let seq = 0;
function makeChannel(): OmniaChannel {
  const s = ++seq;
  return {
    channelId: '0xab' + s.toString(16).padStart(62, '0'),
    fundingTxId: '0x' + 'ef'.repeat(32),
    fundingCoinId: '0x' + 'cc'.repeat(32),
    fundingScript: 'RETURN TRUE',
    programId: DefaultEltooPaymentProgram.id,
    programVersion: DefaultEltooPaymentProgram.version,
    fundingAddress: '0x' + 'dd'.repeat(32),
    tokenId: '0x00',
    tokenScale: 0,
    contestDelayBlocks: 0,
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
    createdAt: 1,
    updatedAt: 1,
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
    onMessage(cb) { listeners[id].add(cb); return () => listeners[id].delete(cb); },
    disconnect() {},
    onReconnecting() { return () => {}; },
    onReconnected() { return () => {}; },
  });
  return { A: make('A', 'B'), B: make('B', 'A') };
}

async function waitFor(cond: () => boolean, ms = 15000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe('createWalletCoordination (RFC-035 B5)', () => {
  beforeEach(() => _resetChannelWatermarks());

  it('drives a two-peer splice round-trip end-to-end', async () => {
    const ch = makeChannel();
    const { A, B } = createLink();
    const aliceLease = makeLease();
    const bobLease = makeLease();

    let finalized: SplicedChannel | undefined;
    const alice = createWalletCoordination({
      channels: new Map([[ch.channelId, ch]]) as never,
      factories: new Map(),
      signer: makeSigner(PKD_ALICE),
      leaseProvider: aliceLease,
      store: createMemoryCoordinationStore(),
      policy: { autoAccept: true },
      verifySignature: mockVerify,
      // R2-RTR-6: in-process round-trip with no broadcaster of its own — the
      // mine-only path must be requested explicitly, never assumed.
      spliceRequireBroadcast: false,
      spliceFinalizeOptions: {
        mineDifficulty: MAX_HASH,
        verifySignature: mockVerify,
        chainProvider: {
          getCoins: async () => [{
            coinid: '0x' + '77'.repeat(32),
            amount: 1500,
            address: ch.fundingAddress,
            tokenid: '0x00',
            spent: false,
            created: '1',
          }],
          getTip: async () => ({ block: 100 }),
          // OMN-074: the successor must be an output of the splice transaction.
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
        },
      },
      onSpliceFinalized: (s) => { finalized = s; },
    });
    const bob = createWalletCoordination({
      channels: new Map([[ch.channelId, ch]]) as never,
      factories: new Map(),
      signer: makeSigner(PKD_BOB),
      leaseProvider: bobLease,
      store: createMemoryCoordinationStore(),
      policy: { autoAccept: true },
      verifySignature: mockVerify,
      // The acceptor is mine-only in this test too.
      spliceRequireBroadcast: false,
    });
    alice.bindPeer(A);
    bob.bindPeer(B);

    await alice.splice.propose(A, alice.coordination, ch, {
      type: 'in',
      additionalCoinId: NEW_COIN_ID,
      additionalCoinAddress: 'Mx' + 'dd'.repeat(20),
      additionalAmount: 500n,
    });

    await waitFor(() => finalized !== undefined);
    expect(finalized!.status).toBe('active');
    expect(bobLease.commitKeyUse).toHaveBeenCalled();
  });

  it('does not sign when approval is denied', async () => {
    const ch = makeChannel();
    const { A, B } = createLink();
    const aliceLease = makeLease();
    const bobLease = makeLease();

    let finalized: SplicedChannel | undefined;
    const alice = createWalletCoordination({
      channels: new Map([[ch.channelId, ch]]) as never,
      factories: new Map(),
      signer: makeSigner(PKD_ALICE),
      leaseProvider: aliceLease,
      store: createMemoryCoordinationStore(),
      policy: { autoAccept: true },
      verifySignature: mockVerify,
      spliceRequireBroadcast: false,
      spliceFinalizeOptions: {
        mineDifficulty: MAX_HASH,
        verifySignature: mockVerify,
        chainProvider: {
          getCoins: async () => [{
            coinid: '0x' + '77'.repeat(32),
            amount: 1500,
            address: ch.fundingAddress,
            tokenid: '0x00',
            spent: false,
            created: '1',
          }],
          getTip: async () => ({ block: 100 }),
          // OMN-074: the successor must be an output of the splice transaction.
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
        },
      },
      onSpliceFinalized: (s) => { finalized = s; },
    });
    const bob = createWalletCoordination({
      channels: new Map([[ch.channelId, ch]]) as never,
      factories: new Map(),
      signer: makeSigner(PKD_BOB),
      leaseProvider: bobLease,
      store: createMemoryCoordinationStore(),
      policy: {},
      verifySignature: mockVerify,
      approval: async () => false,
      spliceRequireBroadcast: false,
    });
    alice.bindPeer(A);
    bob.bindPeer(B);

    await alice.splice.propose(A, alice.coordination, ch, {
      type: 'in',
      additionalCoinId: NEW_COIN_ID,
      additionalCoinAddress: 'Mx' + 'dd'.repeat(20),
      additionalAmount: 500n,
    });
    await new Promise((r) => setTimeout(r, 300));

    expect(finalized).toBeUndefined();
    expect(bobLease.commitKeyUse).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-RTR-6 — the relay composition must be able to satisfy the OMN-203
// publishability gate, and must fail closed (before quiescing) when it cannot.
//
// The relay owns no proof source: it passed no `proofProvider`, so a host with a
// broadcaster made every SPLICE_ACCEPT throw inside `assertPublishable`, and a
// host without one silently ran with `requireBroadcast: false` and advanced an
// unpublished splice.
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-RTR-6 splice composition and the publishability gate', () => {
  const BROADCAST_TXID = '0x' + '99'.repeat(32);
  const spendingProofs = () => ({
    // R2-SPL-8: the publishability gate wants one coin/script proof pair per
    // input, and this fixture's `splice_in` spends two coins (channel + added).
    coinProofs: [new Uint8Array([0x01, 0x02]), new Uint8Array([0x05, 0x06])],
    scriptProofs: [new Uint8Array([0x03, 0x04]), new Uint8Array([0x07, 0x08])],
  });

  function observingLink() {
    const link = createLink();
    const accepted: OmniaMessage[] = [];
    const send = link.B.sendMessage.bind(link.B);
    link.B.sendMessage = async (message: OmniaMessage) => {
      if (message.type === 'SPLICE_ACCEPT') accepted.push(message);
      await send(message);
    };
    return { ...link, accepted };
  }

  function chainObserver(ch: OmniaChannel) {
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

  it('accepts and publishes when a broadcaster is paired with spending proofs', async () => {
    const ch = makeChannel();
    const link = observingLink();
    const aliceLease = makeLease();
    const bobLease = makeLease();
    const broadcast = jest.fn(async () => ({ success: true, txpowid: BROADCAST_TXID }));

    let finalized: SplicedChannel | undefined;
    const alice = createWalletCoordination({
      channels: new Map([[ch.channelId, { ...ch }]]) as never,
      factories: new Map(),
      signer: makeSigner(PKD_ALICE),
      leaseProvider: aliceLease,
      store: createMemoryCoordinationStore(),
      policy: { autoAccept: true },
      verifySignature: mockVerify,
      spliceFinalizeOptions: {
        mineDifficulty: MAX_HASH,
        verifySignature: mockVerify,
        broadcast,
        chainProvider: chainObserver(ch),
      },
      spliceProofProvider: spendingProofs,
      onSpliceFinalized: (s) => { finalized = s; },
    });
    const bob = createWalletCoordination({
      channels: new Map([[ch.channelId, { ...ch }]]) as never,
      factories: new Map(),
      signer: makeSigner(PKD_BOB),
      leaseProvider: bobLease,
      store: createMemoryCoordinationStore(),
      policy: { autoAccept: true },
      verifySignature: mockVerify,
      // The acceptor is handed the same broadcaster + proof source: without both
      // the OMN-203 gate refuses to quiesce and sign.
      spliceFinalizeOptions: {
        mineDifficulty: MAX_HASH,
        verifySignature: mockVerify,
        broadcast,
      },
      spliceProofProvider: spendingProofs,
    });
    alice.bindPeer(link.A);
    bob.bindPeer(link.B);

    await alice.splice.propose(link.A, alice.coordination, ch, {
      type: 'in',
      additionalCoinId: NEW_COIN_ID,
      additionalCoinAddress: 'Mx' + 'dd'.repeat(20),
      additionalAmount: 500n,
    });

    await waitFor(() => finalized !== undefined);

    // The acceptor co-signed instead of throwing before quiescing.
    expect(link.accepted).toHaveLength(1);
    expect(bobLease.reserveKeyUse).toHaveBeenCalled();
    // The proposer published the splice it advanced.
    expect(broadcast).toHaveBeenCalled();
    expect(finalized!.splicePublished).toBe(true);
    expect(finalized!.status).toBe('active');
  });

  it('refuses at construction a broadcaster that can never have proofs', () => {
    const ch = makeChannel();
    expect(() => createWalletCoordination({
      channels: new Map([[ch.channelId, ch]]) as never,
      factories: new Map(),
      signer: makeSigner(PKD_ALICE),
      leaseProvider: makeLease(),
      store: createMemoryCoordinationStore(),
      policy: {},
      verifySignature: mockVerify,
      spliceFinalizeOptions: {
        mineDifficulty: MAX_HASH,
        verifySignature: mockVerify,
        broadcast: async () => ({ success: true }),
      },
    })).toThrow(/spending proofs/);
  });

  it('fails closed before quiescing when no broadcaster is configured', async () => {
    const ch = makeChannel();
    const link = observingLink();
    const bobLease = makeLease();
    const bobChannels = new Map([[ch.channelId, { ...ch }]]);
    let finalized: SplicedChannel | undefined;

    const alice = createWalletCoordination({
      channels: new Map([[ch.channelId, { ...ch }]]) as never,
      factories: new Map(),
      signer: makeSigner(PKD_ALICE),
      leaseProvider: makeLease(),
      store: createMemoryCoordinationStore(),
      policy: { autoAccept: true },
      verifySignature: mockVerify,
      // Mine-only proposer: publishes the returned TxPoW itself.
      spliceRequireBroadcast: false,
      spliceFinalizeOptions: { mineDifficulty: MAX_HASH, verifySignature: mockVerify, chainProvider: chainObserver(ch) },
      onSpliceFinalized: (s) => { finalized = s; },
    });
    const bob = createWalletCoordination({
      channels: bobChannels as never,
      factories: new Map(),
      signer: makeSigner(PKD_BOB),
      leaseProvider: bobLease,
      store: createMemoryCoordinationStore(),
      policy: { autoAccept: true },
      verifySignature: mockVerify,
      // No broadcaster and no explicit mine-only opt-out: the acceptor must not
      // sign a splice nobody can publish.
    });
    alice.bindPeer(link.A);
    bob.bindPeer(link.B);

    await alice.splice.propose(link.A, alice.coordination, ch, {
      type: 'in',
      additionalCoinId: NEW_COIN_ID,
      additionalCoinAddress: 'Mx' + 'dd'.repeat(20),
      additionalAmount: 500n,
    });
    await new Promise((r) => setTimeout(r, 300));

    expect(link.accepted).toEqual([]);
    expect(bobLease.reserveKeyUse).not.toHaveBeenCalled();
    // OMN-203: the refusal happens before quiescing — the channel is untouched.
    expect(bobChannels.get(ch.channelId)!.status).toBe('active');
    expect(finalized).toBeUndefined();
  });
});
