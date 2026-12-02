/**
 * EVIDENCE-7 / EVIDENCE-8 — the transport payload, not just local state.
 *
 * R2-HOST-2: a cooperative factory close must carry the assembled settlement
 * transaction to the acceptor. The acceptor guards `FACTORY_CLOSE_FINALIZED`
 * against the transaction *it* co-signed, so omitting `settlementTxHex` makes
 * every cooperative close fail on the peer even though the proposer reports
 * success.
 *
 * R2-CH-2: a terminal HTLC fulfilment must carry the revealed preimage over the
 * wire. The receiver cannot co-sign a `pending → fulfilled` transition without
 * it, so a local-only happy path hides a receiver that rejects every fulfil.
 *
 * Both tests drive the real production paths: the host RPC handler builds and
 * sends the message, and (for the HTLC) the real integration handler on the
 * other side verifies and co-signs it.
 */

import os from 'node:os';
import {
  addHTLC,
  bindPeerIntegration,
  timeoutHTLC,
  computeOmniaTxDigest,
  DefaultEltooPaymentProgram,
  verifyChannelSignature,
  type OmniaChannel,
} from '@totemsdk/omnia';
import {
  buildFactorySettlement,
  type ChannelFactory,
  type FactoryParticipant,
  type FactorySettlementSignature,
} from '@totemsdk/omnia-factory';
import { amountToAtoms, bytesToHex, hexToBytes, sha3_256 } from '@totemsdk/core';
import { createHostMethods, type HostApiContext } from '../api/methods.js';
import { createOmniaHost } from '../lifecycle.js';
import { assertFactoryCloseSettlement } from '../peer-guards.js';
import { loadConfigFromEnv } from '../config.js';
import { createHostSigning } from '../signing.js';

const atoms = (value: string) => amountToAtoms(value);
const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const ALICE_SEED = '0x' + 'ab'.repeat(32);
const BOB_SEED = '0x' + 'cd'.repeat(32);

function signing(name: string, seed = ALICE_SEED) {
  return createHostSigning(loadConfigFromEnv({
    OMNIA_HOST_SEED: seed,
    OMNIA_HOST_DB: `${os.tmpdir()}/omnia-evidence-${name}-${suffix}.sqlite`,
    // Both parties sign at slot 0 of their own tree; the seeds differ.
    OMNIA_LOCAL_ADDRESS_INDEX: '0',
  }));
}

function operationsStub() {
  return {
    get: () => undefined,
    create: (record: { operationId: string }) => ({ ...record, status: 'pending' }),
    transition: (operationId: string) => ({ operationId, status: 'committed' }),
    listByStatus: () => [],
  };
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  if (!predicate()) throw new Error('condition was not met before the timeout');
}

function deferred<T>() {
  let settle!: (value: T) => void;
  const promise = new Promise<T>((resolve) => { settle = resolve; });
  return { promise, settle };
}

function makeChannel(alicePkd: string, bobPkd: string): OmniaChannel {
  return {
    channelId: '0x' + 'ab'.repeat(32),
    fundingTxId: '0x' + 'ef'.repeat(32),
    fundingCoinId: '0x' + 'cc'.repeat(32),
    fundingScript: 'RETURN TRUE',
    programId: DefaultEltooPaymentProgram.id,
    programVersion: DefaultEltooPaymentProgram.version,
    fundingAddress: '0x' + 'dd'.repeat(32),
    tokenId: '0x00',
    tokenScale: 0,
    totalValue: atoms('1000'),
    parties: [
      // `signState` reserves through each party's own lease provider, which
      // signs at its configured address slot (0 here for both).
      { partyId: 'alice', publicKeyDigest: alicePkd, addressIndex: 0, settlementAddress: '0x' + '44'.repeat(32) },
      { partyId: 'bob', publicKeyDigest: bobPkd, addressIndex: 0, settlementAddress: '0x' + '55'.repeat(32) },
    ],
    balances: { alice: atoms('600'), bob: atoms('400') },
    pendingHTLCs: [],
    currentSequence: 1,
    onChainSequence: 0,
    latestState: null,
    stateLog: [],
    status: 'active',
    channelType: 'direct',
    createdAt: 1_000,
    updatedAt: 1_000,
  } as unknown as OmniaChannel;
}

// ─────────────────────────────────────────────────────────────────────────────
// EVIDENCE-7 — FACTORY_CLOSE_FINALIZED carries the co-signed settlement
// ─────────────────────────────────────────────────────────────────────────────
describe('EVIDENCE-7 factory close transport payload', () => {
  it('carries the assembled settlement transaction the acceptor co-signed', async () => {
    const alice = signing('alice');
    const bob = signing('bob', BOB_SEED);
    const aliceParticipant: FactoryParticipant = {
      partyId: 'alice',
      publicKeyDigest: alice.publicKeyDigest,
      addressIndex: 0,
      contributionAmount: atoms('600'),
      settlementAddress: '0x' + 'a1'.repeat(32),
    };
    const bobParticipant: FactoryParticipant = {
      partyId: 'bob',
      publicKeyDigest: bob.publicKeyDigest,
      addressIndex: 0,
      contributionAmount: atoms('400'),
      settlementAddress: '0x' + 'b2'.repeat(32),
    };
    const factory = {
      factoryId: 'evidence-7-factory',
      participants: [aliceParticipant, bobParticipant],
      totalValue: atoms('1000'),
      tokenId: '0x00',
      tokenScale: 0,
      allocations: { alice: atoms('600'), bob: atoms('400') },
      virtualChannels: [],
      currentSequence: 1,
      status: 'active',
      stateLog: [],
      fundingScript: 'RETURN TRUE',
      fundingAddress: '0x' + '11'.repeat(32),
      fundingCoinId: '0x' + '33'.repeat(32),
      pendingSignatures: {},
    } as unknown as ChannelFactory;

    // The draft the acceptor is asked to co-sign. Its settlement hex is derived
    // from the transaction itself, so it is the exact artefact that must travel.
    const draft = buildFactorySettlement(factory);
    const broadcastId = '0x' + '77'.repeat(32);
    const chain = {
      getTip: async () => ({ block: 10 }),
      getTransaction: async (txpowid: string) => ({ txpowid, block: 5, inputs: [], outputs: [] }),
      getCoin: async () => null,
      getCoins: async () => [],
      submitTransaction: jest.fn(async () => ({ success: true, txpowid: broadcastId })),
      broadcastTxPoW: jest.fn(async () => ({ success: true, txpowid: broadcastId })),
    };

    let peerHandler: ((msg: any) => void) | undefined;
    let bobSignature: Uint8Array | undefined;
    let offeredDigest: Uint8Array | undefined;
    const sent: any[] = [];
    const peer = {
      pubkey: 'bob',
      channelId: factory.factoryId,
      sendMessage: jest.fn(async (msg: any) => {
        sent.push(msg);
        if (msg.type !== 'FACTORY_CLOSE_PROPOSAL') return;
        // R2-HOST-2: the acceptor signs the draft it was actually given.
        const proposed = msg.payload.draft as { txDigest: Uint8Array };
        offeredDigest = proposed.txDigest;
        bobSignature = await bob.signer.sign(proposed.txDigest, { addressIndex: 0, l1: 0, l2: 0 });
        setTimeout(() => peerHandler?.({
          type: 'FACTORY_CLOSE_ACCEPT',
          channelId: msg.channelId,
          nonce: msg.nonce,
          payload: {
            signature: {
              partyId: 'bob',
              signature: bobSignature,
              reservationId: 'bob-reservation',
            } as FactorySettlementSignature,
          },
        }), 0);
      }),
      onMessage: jest.fn((cb: (msg: any) => void) => {
        peerHandler = cb;
        return () => { peerHandler = undefined; };
      }),
      onReconnected: jest.fn(() => () => {}),
      disconnect: jest.fn(),
      isConnected: jest.fn(() => true),
    };

    const context = {
      channels: new Map(),
      operations: operationsStub(),
      signer: alice.signer,
      leaseProvider: alice.leaseProvider,
      chainProvider: chain,
      localParticipant: {
        partyId: 'alice',
        publicKeyDigest: alice.publicKeyDigest,
        addressIndex: 0,
      },
      custodyMode: 'self',
      factories: new Map([[factory.factoryId, factory]]),
      factoryBundles: {
        alice: { signer: alice.signer, leaseProvider: alice.leaseProvider },
      },
      pendingFactoryCloses: new Map(),
      swarm: {
        connectToPeer: jest.fn(async () => peer),
        listenForChannels: jest.fn(() => jest.fn()),
        advertise: jest.fn(),
        broadcast: jest.fn(),
        close: jest.fn(async () => undefined),
      },
    } as unknown as HostApiContext;
    const methods = createHostMethods(context);

    const result = await methods.get('omnia/closeFactory')!({
      operationId: 'evidence-7-close',
      factoryId: factory.factoryId,
      coinProof: '0x' + 'ab'.repeat(16),
    }) as { success: boolean };

    expect(result.success).toBe(true);
    const finalized = sent.find((msg) => msg.type === 'FACTORY_CLOSE_FINALIZED');
    expect(finalized).toBeDefined();

    // The payload carries the settlement transaction itself, not just a txid and
    // a split the acceptor cannot check against its own co-signature.
    expect(typeof finalized!.payload.settlementTxHex).toBe('string');
    expect(finalized!.payload.settlementTxHex).toBe(draft.settlementTxHex);
    expect(finalized!.payload.txId).toBe(broadcastId);

    // The acceptor's own guard accepts this payload against the settlement it
    // co-signed — the property R2-HOST-2 protects.
    expect(() => assertFactoryCloseSettlement(factory, finalized!.payload, {
      settlementTxHex: draft.settlementTxHex,
    })).not.toThrow();

    // The transmitted transaction is the one bob signed: same digest, and his
    // signature verifies against it.
    expect(offeredDigest).toBeDefined();
    expect(Buffer.from(offeredDigest!).toString('hex'))
      .toBe(Buffer.from(computeOmniaTxDigest(draft.settlementDraft)).toString('hex'));
    expect(offeredDigest).toEqual(draft.txDigest);
    await waitFor(() => bobSignature !== undefined);
    expect(verifyChannelSignature(bobSignature!, draft.txDigest, bobParticipant.publicKeyDigest))
      .toBe(true);
  }, 30_000);
});

// ─────────────────────────────────────────────────────────────────────────────
// EVIDENCE-8 — the fulfilment preimage travels with the terminal state
// ─────────────────────────────────────────────────────────────────────────────
describe('EVIDENCE-8 HTLC terminal transition over the wire', () => {
  it('transmits the fulfilment preimage so the receiver co-signs the terminal state', async () => {
    const alice = signing('alice');
    const bob = signing('bob', BOB_SEED);
    const channel = makeChannel(alice.publicKeyDigest, bob.publicKeyDigest);

    const preimage = '0x' + '7a'.repeat(32);
    const hashlock = '0x' + bytesToHex(sha3_256(hexToBytes(preimage)));
    const added = await addHTLC(channel, {
      amount: atoms('100'),
      hashlock,
      timeoutBlock: 100n,
      direction: 'offered',
      counterpartPublicKeyDigest: bob.publicKeyDigest,
    }, alice.leaseProvider, alice.signer);
    expect(added.error).toBeUndefined();

    // Bob's persisted view: the channel at sequence 1 with the pending HTLC.
    const bobStore = new Map<string, OmniaChannel>([[channel.channelId, added.channel]]);

    // The receiver is the real integration handler, not a stub: it verifies the
    // proposed terminal state and co-signs it.
    const bobAck = deferred<any>();
    const bobSent: any[] = [];
    let bobHandler: ((msg: any) => void) | undefined;
    const bobPeer = {
      pubkey: 'alice',
      channelId: channel.channelId,
      sendMessage: jest.fn(async (msg: any) => {
        bobSent.push(msg);
        if (msg.type === 'ACK' || msg.type === 'ERROR') bobAck.settle(msg);
      }),
      onMessage: jest.fn((cb: (msg: any) => void) => {
        bobHandler = cb;
        return () => { bobHandler = undefined; };
      }),
      disconnect: jest.fn(),
      isConnected: jest.fn(() => true),
    };
    const unbind = bindPeerIntegration(bobPeer, bobStore, {
      signer: bob.signer,
      leaseProvider: bob.leaseProvider,
      chainProvider: { getTip: async () => ({ block: 10 }) },
    });

    // Alice's transport: capture what the host sent and hand it to bob.
    const sent: any[] = [];
    const alicePeer = {
      pubkey: 'bob',
      channelId: channel.channelId,
      sendMessage: jest.fn(async (msg: any) => {
        sent.push(msg);
        if (msg.type === 'STATE_UPDATE') bobHandler?.(msg);
      }),
      onMessage: jest.fn(() => () => {}),
      onReconnected: jest.fn(() => () => {}),
      disconnect: jest.fn(),
      isConnected: jest.fn(() => true),
    };

    const context = {
      channels: new Map([[channel.channelId, added.channel]]),
      operations: operationsStub(),
      signer: alice.signer,
      leaseProvider: alice.leaseProvider,
      chainProvider: { getTip: async () => ({ block: 10 }) },
      localParticipant: {
        partyId: 'alice',
        publicKeyDigest: alice.publicKeyDigest,
        addressIndex: 0,
      },
      custodyMode: 'self',
      swarm: {
        connectToPeer: jest.fn(async () => alicePeer),
        listenForChannels: jest.fn(() => jest.fn()),
        advertise: jest.fn(),
        broadcast: jest.fn(),
        close: jest.fn(async () => undefined),
      },
    } as unknown as HostApiContext;
    const methods = createHostMethods(context);

    try {
      const fulfilled = await methods.get('omnia/fulfillHTLC')!({
        operationId: 'evidence-8-fulfil',
        channelId: channel.channelId,
        htlcId: added.htlcId,
        preimage,
      }) as { success: boolean };
      expect(fulfilled.success).toBe(true);

      // The wire message carries the preimage that proves the terminal state.
      const update = sent.find((msg) => msg.type === 'STATE_UPDATE');
      expect(update).toBeDefined();
      expect(update!.payload.preimage).toBe(preimage);

      // And the receiver accepts it: an ACK with bob's co-signature, not ERROR.
      const ack = await bobAck.promise;
      expect(ack.type).toBe('ACK');
      expect(ack.payload.ok).toBe(true);
      expect(Object.keys(ack.payload.partialState.signatures)).toContain('bob');
      const coSigned = bobStore.get(channel.channelId)!;
      expect(coSigned.pendingHTLCs.find((htlc) => htlc.htlcId === added.htlcId)?.status)
        .toBe('fulfilled');

      // Negative control: the same state without the preimage is rejected, so
      // the assertion above is the property and not a coincidental accept.
      const freshStore = new Map<string, OmniaChannel>([[channel.channelId, added.channel]]);
      const reject = deferred<any>();
      const freshPeer = {
        pubkey: 'alice',
        channelId: channel.channelId,
        sendMessage: jest.fn(async (msg: any) => {
          if (msg.type === 'ACK' || msg.type === 'ERROR') reject.settle(msg);
        }),
        onMessage: jest.fn(() => () => {}),
        disconnect: jest.fn(),
        isConnected: jest.fn(() => true),
      };
      let freshHandler: ((msg: any) => void) | undefined;
      freshPeer.onMessage = jest.fn((cb: (msg: any) => void) => {
        freshHandler = cb;
        return () => { freshHandler = undefined; };
      });
      const unbindFresh = bindPeerIntegration(freshPeer, freshStore, {
        signer: bob.signer,
        leaseProvider: bob.leaseProvider,
        chainProvider: { getTip: async () => ({ block: 10 }) },
      });
      try {
        const withoutPreimage = { ...update!.payload };
        delete (withoutPreimage as { preimage?: unknown }).preimage;
        freshHandler!({
          type: 'STATE_UPDATE',
          channelId: channel.channelId,
          nonce: update!.nonce + 1,
          payload: withoutPreimage,
        });
        const verdict = await reject.promise;
        expect(verdict.type).toBe('ERROR');
        expect(String(verdict.payload.error)).toMatch(/revealed preimage/);
      } finally {
        unbindFresh();
      }
    } finally {
      unbind();
    }
  }, 30_000);
});

// ─────────────────────────────────────────────────────────────────────────────
// EVIDENCE-9 — an inbound timeout is judged against the tip at message time
// ─────────────────────────────────────────────────────────────────────────────
describe('EVIDENCE-9 HTLC timeout uses the live chain tip', () => {
  /**
   * Builds the alice→bob wire and the two receiver configurations:
   *
   *  - `live`     — what the host supplies: a function that reads the tip when
   *                 the message arrives.
   *  - `absent`   — no height at all, the state before R2-CH-2's second half.
   *
   * Returns the sender-side capture and the two receiver stores.
   */
  async function rig(timeoutBlock: bigint) {
    const alice = signing('alice');
    const bob = signing('bob', BOB_SEED);
    const channel = makeChannel(alice.publicKeyDigest, bob.publicKeyDigest);
    // The update watermark is keyed by channel id and is process-global; a
    // shared fixture id would leak a sequence between tests.
    channel.channelId = '0x' + Math.random().toString(16).slice(2).padStart(64, '0');

    const added = await addHTLC(channel, {
      amount: atoms('100'),
      hashlock: '0x' + '11'.repeat(32),
      timeoutBlock,
      direction: 'offered',
      counterpartPublicKeyDigest: bob.publicKeyDigest,
    }, alice.leaseProvider, alice.signer);
    expect(added.error).toBeUndefined();

    const store = new Map<string, OmniaChannel>([[channel.channelId, added.channel]]);
    const ack = deferred<any>();
    const peerSent: any[] = [];
    let handler: ((msg: any) => void) | undefined;
    const receiverPeer = {
      pubkey: 'alice',
      channelId: channel.channelId,
      sendMessage: jest.fn(async (msg: any) => {
        peerSent.push(msg);
        if (msg.type === 'ACK' || msg.type === 'ERROR') ack.settle(msg);
      }),
      onMessage: jest.fn((cb: (msg: any) => void) => {
        handler = cb;
        return () => { handler = undefined; };
      }),
      disconnect: jest.fn(),
      isConnected: jest.fn(() => true),
    };

    const sent: any[] = [];
    const senderPeer = {
      pubkey: 'bob',
      channelId: channel.channelId,
      sendMessage: jest.fn(async (msg: any) => {
        sent.push(msg);
        if (msg.type === 'STATE_UPDATE') handler?.(msg);
      }),
      onMessage: jest.fn(() => () => {}),
      onReconnected: jest.fn(() => () => {}),
      disconnect: jest.fn(),
      isConnected: jest.fn(() => true),
    };

    const context = {
      channels: new Map([[channel.channelId, added.channel]]),
      operations: operationsStub(),
      signer: alice.signer,
      leaseProvider: alice.leaseProvider,
      // Alice's own view of the tip. The receiver must not reuse this: it
      // reads its own provider through `chainHeight`.
      chainProvider: { getTip: async () => ({ block: Number(timeoutBlock) }) },
      localParticipant: {
        partyId: 'alice',
        publicKeyDigest: alice.publicKeyDigest,
        addressIndex: 0,
      },
      custodyMode: 'self',
      swarm: {
        connectToPeer: jest.fn(async () => senderPeer),
        listenForChannels: jest.fn(() => jest.fn()),
        advertise: jest.fn(),
        broadcast: jest.fn(),
        close: jest.fn(async () => undefined),
      },
    } as unknown as HostApiContext;

    return { alice, bob, channel, added, store, ack, sent, receiverPeer, context };
  }

  it('co-signs a timeout when the receiver reads a tip at or past the timeout block', async () => {
    const r = await rig(100n);
    // The host's wiring: a live tip that moves forward, not a captured number.
    let tip = 99;
    const unbind = bindPeerIntegration(r.receiverPeer, r.store, {
      signer: r.bob.signer,
      leaseProvider: r.bob.leaseProvider,
      chainHeight: async () => tip,
    });

    try {
      // Before the chain reaches the block the same message must be refused:
      // this proves the value is read per message, not taken once.
      const methods = createHostMethods(r.context);
      // Alice's own clock is already past the timeout, so her send is valid;
      // bob's tip is what decides whether he co-signs.
      await expect(methods.get('omnia/timeoutHTLC')!({
        operationId: 'evidence-9-early',
        channelId: r.channel.channelId,
        htlcId: r.added.htlcId,
      })).resolves.toEqual({ success: true, channelId: r.channel.channelId, sequence: 3 });

      const refused = await r.ack.promise;
      expect(refused.type).toBe('ERROR');
      expect(String(refused.payload.error)).toMatch(/timed out before block 100/);
    } finally {
      unbind();
    }

    // Now the chain reaches the block: the same transition is accepted.
    tip = 100;
    const r2 = await rig(100n);
    const unbind2 = bindPeerIntegration(r2.receiverPeer, r2.store, {
      signer: r2.bob.signer,
      leaseProvider: r2.bob.leaseProvider,
      chainHeight: async () => tip,
    });
    try {
      const methods = createHostMethods(r2.context);
      await methods.get('omnia/timeoutHTLC')!({
        operationId: 'evidence-9-live',
        channelId: r2.channel.channelId,
        htlcId: r2.added.htlcId,
      });
      const ack = await r2.ack.promise;
      expect(ack.type).toBe('ACK');
      expect(ack.payload.ok).toBe(true);
      expect(Object.keys(ack.payload.partialState.signatures)).toContain('bob');
      const coSigned = r2.store.get(r2.channel.channelId)!;
      expect(coSigned.pendingHTLCs.find((h) => h.htlcId === r2.added.htlcId)?.status)
        .toBe('timed_out');
    } finally {
      unbind2();
    }
  }, 30_000);

  it('refuses a timeout when the receiver has no authoritative height', async () => {
    const r = await rig(100n);
    const unbind = bindPeerIntegration(r.receiverPeer, r.store, {
      signer: r.bob.signer,
      leaseProvider: r.bob.leaseProvider,
    });
    try {
      const methods = createHostMethods(r.context);
      await methods.get('omnia/timeoutHTLC')!({
        operationId: 'evidence-9-absent',
        channelId: r.channel.channelId,
        htlcId: r.added.htlcId,
      });
      const ack = await r.ack.promise;
      expect(ack.type).toBe('ERROR');
      expect(String(ack.payload.error)).toMatch(/cannot time out without authoritative chain height/);
      const untouched = r.store.get(r.channel.channelId)!;
      expect(untouched.pendingHTLCs.find((h) => h.htlcId === r.added.htlcId)?.status)
        .toBe('pending');
    } finally {
      unbind();
    }
  }, 30_000);
});

// ─────────────────────────────────────────────────────────────────────────────
// EVIDENCE-9 — the host, as constructed, supplies a live tip
// ─────────────────────────────────────────────────────────────────────────────
describe('EVIDENCE-9 host integration wiring', () => {
  it('reads the chain tip through the host construction, not a captured number', async () => {
    const alice = signing('alice');
    const bob = signing('bob', BOB_SEED);
    const channel = makeChannel(alice.publicKeyDigest, bob.publicKeyDigest);
    channel.channelId = '0x' + Math.random().toString(16).slice(2).padStart(64, '0');

    const added = await addHTLC(channel, {
      amount: atoms('100'),
      hashlock: '0x' + '11'.repeat(32),
      timeoutBlock: 100n,
      direction: 'offered',
      counterpartPublicKeyDigest: bob.publicKeyDigest,
    }, alice.leaseProvider, alice.signer);
    expect(added.error).toBeUndefined();

    // Alice signs the timeout at block 100 and sends the state the host's
    // sendHtlcState would send.
    const timedOut = await timeoutHTLC(
      added.channel,
      added.htlcId,
      alice.leaseProvider,
      { getTip: async () => ({ block: 100 }) },
      alice.signer,
    );
    expect(timedOut.error).toBeUndefined();

    let listen: ((peer: any, msg: any) => void) | undefined;
    const replies: any[] = [];
    let boundHandler: ((msg: any) => void) | undefined;
    const peer = {
      pubkey: 'alice',
      channelId: channel.channelId,
      sendMessage: jest.fn(async (msg: any) => { replies.push(msg); }),
      onMessage: jest.fn((cb: (msg: any) => void) => {
        boundHandler = cb;
        return () => { boundHandler = undefined; };
      }),
      disconnect: jest.fn(),
      isConnected: jest.fn(() => true),
    };

    // The host owns the tip. It moves between construction and the message.
    let tip = 99;
    const config = loadConfigFromEnv({
      OMNIA_HOST_SEED: BOB_SEED,
      OMNIA_HOST_DB: `${os.tmpdir()}/omnia-evidence-9-${suffix}.sqlite`,
      OMNIA_LOCAL_ADDRESS_INDEX: '0',
    });
    const host = createOmniaHost(config, {
      channelStore: new Map([[channel.channelId, added.channel]]),
      operationStore: operationsStub() as any,
      signer: bob.signer,
      leaseProvider: bob.leaseProvider,
      chainProvider: { getTip: async () => ({ block: tip }) },
      swarm: {
        advertise: jest.fn(),
        connectToPeer: jest.fn(async () => peer),
        listenForChannels: jest.fn((cb: (peer: any, msg: any) => void) => {
          listen = cb;
          return () => { listen = undefined; };
        }),
        broadcast: jest.fn(),
        close: jest.fn(async () => undefined),
      },
      controlServer: {
        listen: jest.fn(async () => undefined),
        close: jest.fn(async () => undefined),
      } as any,
    });

    try {
      await host.start();
      expect(listen).toBeDefined();

      // Bob's tip is still short of the timeout: the host must refuse.
      listen!(peer, {
        type: 'STATE_UPDATE',
        channelId: channel.channelId,
        nonce: 1,
        payload: timedOut.partialState,
      });
      await waitFor(() => replies.length > 0, 20_000);
      expect(replies[0].type).toBe('ERROR');
      expect(String(replies[0].payload.error)).toMatch(/timed out before block 100/);

      // The chain reaches the block; the same host accepts without a restart.
      tip = 100;
      replies.length = 0;
      listen!(peer, {
        type: 'STATE_UPDATE',
        channelId: channel.channelId,
        nonce: 2,
        payload: timedOut.partialState,
      });
      // Subsequent messages arrive on the per-peer handler the host bound.
      expect(boundHandler).toBeDefined();
      boundHandler!({
        type: 'STATE_UPDATE',
        channelId: channel.channelId,
        nonce: 2,
        payload: timedOut.partialState,
      });
      await waitFor(() => replies.length > 0, 20_000);
      expect(replies[0].type).toBe('ACK');
      expect(replies[0].payload.ok).toBe(true);
      expect(Object.keys(replies[0].payload.partialState.signatures)).toContain('bob');
    } finally {
      await host.close();
    }
  }, 30_000);
});
