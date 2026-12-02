/**
 * OMN-203 / OMN-216 — finalizeSplice must publish the exact transaction, never
 * retire a predecessor for an unpublished tx, and anchor successor lineage to
 * the coin the splice actually spends.
 */

import { sha3_256 } from '@totemsdk/core';
import { MAX_HASH } from '@totemsdk/txpow';
import { _resetChannelWatermarks, DefaultEltooPaymentProgram } from '@totemsdk/omnia';
import type { OmniaChannel, ChannelSigner } from '@totemsdk/omnia';
import type { SigningIndices, WotsLeaseProvider } from '@totemsdk/wots-lease';
import {
  quiesceChannel,
  proposeSpliceIn,
  proposeSpliceOut,
  acceptSplice,
  finalizeSplice,
} from '../index.js';
import type {
  SpliceLeaseProvider,
  PendingSpliceRecord,
  QuiescedChannel,
} from '../index.js';

const PKD_ALICE = '0x' + 'aa'.repeat(32);
const PKD_BOB = '0x' + 'bb'.repeat(32);
const FUNDING_COIN_ID = '0x' + 'cc'.repeat(32);
const LIVE_COIN_ID = '0x' + 'c1'.repeat(32);
const FUNDING_ADDRESS = '0x' + 'dd'.repeat(32);
const SUCCESSOR_COIN_ID = '0x' + '77'.repeat(32);
const NEW_COIN_ID = '0x' + '11'.repeat(32);
const COLOURED_TOKEN = '0x' + 'aa'.repeat(32);
const SPLICE_COIN_ADDRESS = 'Mx' + 'dd'.repeat(20);
const SPLICE_TX_ID = '0x' + '99'.repeat(32);

function mockVerify(sig: Uint8Array, digest: Uint8Array, pkd: string): boolean {
  const expected = sha3_256(new Uint8Array([...Buffer.from(pkd.slice(2), 'hex'), ...digest]));
  return expected.length === sig.length && expected.every((b, i) => b === sig[i]);
}

function makeSigner(pkd: string): ChannelSigner {
  return {
    publicKeyDigest: pkd,
    async sign(payload: Uint8Array, _indices: SigningIndices) {
      return sha3_256(new Uint8Array([...Buffer.from(pkd.slice(2), 'hex'), ...payload]));
    },
  };
}

function makeWotsLease(): WotsLeaseProvider {
  let counter = 0;
  return {
    reserveKeyUse: jest.fn(async () => ({
      reservationId: `res-${++counter}`,
      indices: { l1: counter, l2: 0, addressIndex: 0 },
      expiresAt: Date.now() + 3_600_000,
    })),
    commitKeyUse: jest.fn(async () => {}),
    burnReservation: jest.fn(async () => {}),
    getLocalWatermark: async (treeId: string) => ({
      treeId, addressCursor: 0, l1Cursor: 0, l2Cursor: 0, unavailableCount: 0, capacity: 4096,
    }),
    publishWatermark: async () => {},
    syncLeaseJournal: async () => ({ synced: true, conflicts: [] }),
    verifyLeaseCertificate: async () => true,
  } as unknown as WotsLeaseProvider;
}

function makeLeaseProvider(pkd: string): SpliceLeaseProvider {
  return { signer: makeSigner(pkd), wotsLease: makeWotsLease() };
}

let channelSeq = 0;
function makeChannel(overrides: Partial<OmniaChannel> = {}): OmniaChannel {
  const seq = ++channelSeq;
  return {
    channelId: '0xab' + seq.toString(16).padStart(62, '0'),
    fundingTxId: '0x' + 'ef'.repeat(32),
    fundingCoinId: FUNDING_COIN_ID,
    fundingScript: 'RETURN TRUE',
    programId: DefaultEltooPaymentProgram.id,
    programVersion: DefaultEltooPaymentProgram.version,
    fundingAddress: FUNDING_ADDRESS,
    tokenId: '0x00',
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
    ...overrides,
  } as OmniaChannel;
}

interface Prepared {
  ch: OmniaChannel;
  q: QuiescedChannel;
  proposal: Awaited<ReturnType<typeof proposeSpliceIn>>;
  acceptance: Awaited<ReturnType<typeof acceptSplice>>;
  mineOptions: Record<string, unknown>;
}

async function prepare(
  ch: OmniaChannel,
  additionalAmount = 500n,
  newBalances?: Record<string, bigint>,
): Promise<Prepared> {
  const aliceLp = makeLeaseProvider(PKD_ALICE);
  const bobLp = makeLeaseProvider(PKD_BOB);
  const q = await quiesceChannel(ch, aliceLp);
  const proposal = await proposeSpliceIn(
    q,
    NEW_COIN_ID,
    additionalAmount,
    aliceLp,
    newBalances,
    SPLICE_COIN_ADDRESS,
  );
  const acceptance = await acceptSplice(q, proposal, bobLp, {
    verifySignature: mockVerify,
    authorize: async () => undefined,
  });
  return {
    ch,
    q,
    proposal,
    acceptance,
    mineOptions: {
      mineDifficulty: MAX_HASH,
      verifySignature: mockVerify,
      proposerLeaseProvider: aliceLp.wotsLease,
      acceptorLeaseProvider: bobLp.wotsLease,
      coinProofs: [new Uint8Array([1, 2, 3]), new Uint8Array([1, 2, 4])],
      scriptProofs: [new Uint8Array([4, 5, 6]), new Uint8Array([4, 5, 7])],
    },
  };
}

/** A one-input splice-out counterpart of `prepare` (R2-SPL-8 coverage test). */
async function prepareSpliceOut(ch: OmniaChannel): Promise<Prepared> {
  const aliceLp = makeLeaseProvider(PKD_ALICE);
  const bobLp = makeLeaseProvider(PKD_BOB);
  const q = await quiesceChannel(ch, aliceLp);
  const proposal = await proposeSpliceOut(q, 200n, SPLICE_COIN_ADDRESS, aliceLp, {
    alice: 400n,
    bob: 400n,
  });
  const acceptance = await acceptSplice(q, proposal, bobLp, {
    verifySignature: mockVerify,
    authorize: async () => undefined,
  });
  return {
    ch,
    q,
    proposal,
    acceptance,
    mineOptions: {
      mineDifficulty: MAX_HASH,
      verifySignature: mockVerify,
      proposerLeaseProvider: aliceLp.wotsLease,
      acceptorLeaseProvider: bobLp.wotsLease,
    },
  };
}

/** A chain observer whose splice transaction spends `predecessorCoinId`. */
function observer(predecessorCoinId: string, tokenId = '0x00', successorAmount: number | string = 1500) {
  return {
    getCoins: async () => [{
      coinid: SUCCESSOR_COIN_ID,
      amount: successorAmount,
      address: FUNDING_ADDRESS,
      tokenid: tokenId,
      spent: false,
      created: '1',
    }],
    getTip: async () => ({ block: 100 }),
    getTransaction: async (txpowid: string) => ({
      txpowid,
      inputs: [{ coinId: predecessorCoinId }],
      outputs: [{
        coinId: SUCCESSOR_COIN_ID,
        address: FUNDING_ADDRESS,
        amount: String(successorAmount),
        tokenId,
      }],
    }),
  };
}

describe('finalizeSplice publication and lineage (OMN-203 / OMN-216)', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
  });

  it('OMN-216: anchors lineage to latestCoinId when an update has confirmed', async () => {
    const ch = makeChannel({ latestCoinId: LIVE_COIN_ID });
    const { q, proposal, acceptance, mineOptions } = await prepare(ch);

    const spliced = await finalizeSplice(q, proposal, acceptance, {
      ...mineOptions,
      broadcast: async () => ({ txpowid: SPLICE_TX_ID }),
      // The splice spends the live coin, not the original funding coin.
      chainProvider: observer(LIVE_COIN_ID),
    });

    expect(spliced.status).toBe('active');
    expect(spliced.spliceFundingCoinId).toBe(SUCCESSOR_COIN_ID);
    expect(q.status).toBe('spliced');
  });

  // R2-SPL-3: the successor must become the channel's live coin, or the next
  // splice anchors lineage to the coin this one already spent.
  it('R2-SPL-3: advances latestCoinId and onChainSequence to the successor', async () => {
    const ch = makeChannel({ latestCoinId: LIVE_COIN_ID, onChainSequence: 3 });
    const { q, proposal, acceptance, mineOptions } = await prepare(ch);

    const spliced = await finalizeSplice(q, proposal, acceptance, {
      ...mineOptions,
      broadcast: async () => ({ txpowid: SPLICE_TX_ID }),
      chainProvider: observer(LIVE_COIN_ID),
    });

    expect(spliced.latestCoinId).toBe(SUCCESSOR_COIN_ID);
    expect(spliced.onChainSequence).toBe(proposal.spliceTxDraft.nextSequence);
    expect(spliced.latestCoinId).not.toBe(LIVE_COIN_ID);
  });

  it('OMN-216: a post-broadcast lineage failure leaves a recoverable record', async () => {
    const ch = makeChannel();
    const { q, proposal, acceptance, mineOptions } = await prepare(ch);

    const saved: PendingSpliceRecord[] = [];
    const clear = jest.fn(async () => undefined);

    const spliced = await finalizeSplice(q, proposal, acceptance, {
      ...mineOptions,
      broadcast: async () => ({ txpowid: SPLICE_TX_ID }),
      pendingSpliceStore: {
        save: async (record) => { saved.push({ ...record }); },
        clear,
        list: () => [],
      },
      // The transaction claims to spend some other coin.
      chainProvider: observer('0x' + 'ee'.repeat(32)),
    });

    expect(spliced.status).toBe('funding_pending');
    expect(spliced.spliceObservationError).toMatch(/does not spend predecessor/);
    // The transaction is on chain: the predecessor must advance, and the journal
    // must stay for recovery.
    expect(q.status).toBe('spliced');
    expect(clear).not.toHaveBeenCalled();
    expect(saved.at(-1)?.published).toBe(true);
    expect(saved.at(-1)?.lastError).toMatch(/does not spend predecessor/);
  });

  it('OMN-203: a mine-only finalize returns the hex and leaves the predecessor quiesced', async () => {
    const ch = makeChannel();
    const { q, proposal, acceptance, mineOptions } = await prepare(ch);

    const spliced = await finalizeSplice(q, proposal, acceptance, { ...mineOptions });

    expect(spliced.splicePublished).toBe(false);
    expect(spliced.spliceTxHex).toMatch(/^[0-9a-f]+$/);
    // Nothing was published, so the quiesced channel is still live.
    expect(q.status).toBe('quiesced');
    expect(ch.status).toBe('active');
  });

  it('OMN-203: the exact mined hex is journaled even without a broadcaster', async () => {
    const ch = makeChannel();
    const { q, proposal, acceptance, mineOptions } = await prepare(ch);

    const saved: PendingSpliceRecord[] = [];
    const spliced = await finalizeSplice(q, proposal, acceptance, {
      ...mineOptions,
      pendingSpliceStore: {
        save: async (record) => { saved.push({ ...record }); },
        clear: async () => undefined,
        list: () => [],
      },
    });

    expect(saved).toHaveLength(1);
    expect(saved[0]!.txHex).toBe(spliced.spliceTxHex);
    expect(saved[0]!.published).toBe(false);
    // The journal names the successor in raw atoms.
    expect(saved[0]!.expected?.amount).toBe('1500');
  });

  it('OMN-202: a coloured successor is observed at its raw coin amount', async () => {
    const ch = makeChannel({
      tokenId: COLOURED_TOKEN,
      tokenScale: 2,
      totalValue: 10_000n,
      balances: { alice: 6_000n, bob: 4_000n },
    });
    const { q, proposal, acceptance, mineOptions } = await prepare(
      ch,
      5_000n,
      { alice: 9_000n, bob: 6_000n },
    );

    const spliced = await finalizeSplice(q, proposal, acceptance, {
      ...mineOptions,
      broadcast: async () => ({ txpowid: SPLICE_TX_ID }),
      // 15_000 scaled units at tokenScale 2 = 150 raw atoms on chain.
      chainProvider: observer(FUNDING_COIN_ID, COLOURED_TOKEN, 150),
    });

    expect(spliced.status).toBe('active');
    expect(spliced.totalValue).toBe(15_000n);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-SPL-8 — the witness needs one proof pair per spending input.
//
// A splice-in spends the channel coin and the added coin. Checking only
// "at least one proof" let both parties sign a TxPoW whose witness can never
// validate the second input on chain.
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-SPL-8 spending proof coverage', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
  });

  it('rejects one coin proof pair for a two-input splice before mining', async () => {
    const ch = makeChannel();
    const { q, proposal, acceptance, mineOptions } = await prepare(ch);
    expect(proposal.spliceTxDraft.inputs).toHaveLength(2);

    const broadcast = jest.fn(async () => ({ txpowid: SPLICE_TX_ID }));
    await expect(finalizeSplice(q, proposal, acceptance, {
      ...mineOptions,
      broadcast,
      coinProofs: [new Uint8Array([1, 2, 3])],
      scriptProofs: [new Uint8Array([4, 5, 6])],
    })).rejects.toThrow(/requires coin and script proofs for every spending input \(2 inputs/);

    expect(broadcast).not.toHaveBeenCalled();
    // Nothing was published, so the predecessor is still awaiting the splice.
    expect(q.status).toBe('quiesced');
  });

  it('rejects two coin proofs with a single script proof', async () => {
    const ch = makeChannel();
    const { q, proposal, acceptance, mineOptions } = await prepare(ch);

    await expect(finalizeSplice(q, proposal, acceptance, {
      ...mineOptions,
      broadcast: async () => ({ txpowid: SPLICE_TX_ID }),
      coinProofs: [new Uint8Array([1]), new Uint8Array([2])],
      scriptProofs: [new Uint8Array([3])],
    })).rejects.toThrow(/got 2 coin proof\(s\) and 1 script proof\(s\)/);
  });

  it('accepts one pair for a one-input splice-out', async () => {
    const ch = makeChannel();
    const { q, proposal, acceptance, mineOptions } = await prepareSpliceOut(ch);
    expect(proposal.spliceTxDraft.inputs).toHaveLength(1);

    const spliced = await finalizeSplice(q, proposal, acceptance, {
      ...mineOptions,
      broadcast: async () => ({ txpowid: SPLICE_TX_ID }),
      coinProofs: [new Uint8Array([1, 2, 3])],
      scriptProofs: [new Uint8Array([4, 5, 6])],
    });
    expect(spliced.splicePublished).toBe(true);
  });
});
