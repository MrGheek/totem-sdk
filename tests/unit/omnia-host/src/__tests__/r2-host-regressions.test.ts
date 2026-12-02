/**
 * Round-2 host findings (R2-HOST-3 … 11).
 *
 * Each test is a regression probe for one finding: revert the corresponding
 * source change and the test goes red.
 */

import os from 'node:os';
import { SyncSqliteStore } from '@totemsdk/storage/sqlite-sync';
import { amountToAtoms } from '@totemsdk/core';
import {
  DefaultEltooPaymentProgram,
  signRequestPayload,
  signState,
  verifyChannelSignature,
  type OmniaChannel,
} from '@totemsdk/omnia';
import { computeSpliceTxDigest } from '@totemsdk/omnia-splice';
import type { ChannelFactory, FactoryParticipant } from '@totemsdk/omnia-factory';
import { createOmniaHost } from '../lifecycle.js';
import { createHostMethods, reconcilePendingCloses, type HostApiContext } from '../api/methods.js';
import { HOST_NAMESPACES, PersistentMap } from '../stores/persistent-map.js';
import { loadConfigFromEnv } from '../config.js';
import { createHostSigning } from '../signing.js';

const atoms = (value: string | number) => amountToAtoms(String(value));
const hex = (u8: Uint8Array) => '0x' + Buffer.from(u8).toString('hex');
const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const ALICE_SEED = '0x' + 'ab'.repeat(32);
const BOB_SEED = '0x' + 'cd'.repeat(32);

function signing(name: string, seed = ALICE_SEED, extra: NodeJS.ProcessEnv = {}) {
  return createHostSigning(loadConfigFromEnv({
    OMNIA_HOST_SEED: seed,
    OMNIA_HOST_DB: `${os.tmpdir()}/omnia-r2-host-${name}-${suffix}.sqlite`,
    ...extra,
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
      { partyId: 'alice', publicKeyDigest: alicePkd, addressIndex: 0, settlementAddress: '0x' + '44'.repeat(32) },
      { partyId: 'bob', publicKeyDigest: bobPkd, addressIndex: 1, settlementAddress: '0x' + '55'.repeat(32) },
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
  };
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(20);
  }
  if (!predicate()) throw new Error('condition was not met before the timeout');
}

// ─────────────────────────────────────────────────────────────────────────────
// R2-HOST-5: a failed delivery must not consume the prepared payment
// ─────────────────────────────────────────────────────────────────────────────
describe('R2-HOST-5 submitPay delivery ordering', () => {
  it('leaves the channel and the prepared package intact when the send fails, so the OMN-145 retry works', async () => {
    const alice = signing('host5');
    const bob = signing('host5-bob', BOB_SEED);
    const channel = makeChannel(alice.publicKeyDigest, bob.publicKeyDigest);
    // `signState` reserves through bob's own lease provider, which signs at his
    // configured address index (0).
    channel.parties[1] = { ...channel.parties[1], addressIndex: 0 };

    let failSends = true;
    let onMessage: ((msg: any) => void) | undefined;
    const sent: any[] = [];
    const peer = {
      pubkey: 'bob',
      channelId: channel.channelId,
      sendMessage: jest.fn(async (msg: any) => {
        if (failSends) throw new Error('transport down');
        sent.push(msg);
        if (msg.type !== 'STATE_UPDATE') return;
        // R2-CH-6: the ACK carries the peer's co-signed partial state.
        const partial = await signState(
          { ...channel, localSigner: bob.signer } as OmniaChannel,
          { newSequence: msg.payload.sequence, newBalances: msg.payload.balances },
          bob.leaseProvider,
          bob.signer,
        );
        setTimeout(() => onMessage?.({
          type: 'ACK',
          channelId: msg.channelId,
          nonce: msg.nonce,
          payload: { ok: true, counterpartyPartialState: partial, counterpartyClosePackage: partial.closePackage },
        }), 0);
      }),
      onMessage: jest.fn((cb: (msg: any) => void) => {
        onMessage = cb;
        return () => { onMessage = undefined; };
      }),
      onReconnected: jest.fn(() => () => {}),
      disconnect: jest.fn(),
      isConnected: jest.fn(() => true),
    };
    const context = {
      channels: new Map([[channel.channelId, channel]]),
      preparedPay: new Map(),
      operations: operationsStub(),
      signer: alice.signer,
      leaseProvider: alice.leaseProvider,
      chainProvider: {},
      localParticipant: { partyId: 'alice', publicKeyDigest: alice.publicKeyDigest, addressIndex: 0 },
      custodyMode: 'self',
      swarm: { connectToPeer: jest.fn(async () => peer) },
    } as unknown as HostApiContext;
    const methods = createHostMethods(context);

    const prepared = await methods.get('omnia/preparePay')!({
      operationId: 'prep-r2-host-5',
      channelId: channel.channelId,
      amount: '100',
    });
    const requests = (prepared as any).requests;
    const updateIndices = { addressIndex: 0, l1: 1, l2: 0 };
    const settlementIndices = { addressIndex: 0, l1: 2, l2: 0 };
    const intentSignature = await alice.signer.sign(signRequestPayload(requests.intent), updateIndices);
    const updateSignature = await alice.signer.sign(requests.update.digest, updateIndices);
    const settlementSignature = await alice.signer.sign(requests.settlement.digest, settlementIndices);
    const submitParams = {
      operationId: 'submit-r2-host-5',
      preparedOperationId: 'prep-r2-host-5',
      intentSignature: hex(intentSignature),
      updateSignature: hex(updateSignature),
      updateIndices,
      settlementSignature: hex(settlementSignature),
      settlementIndices,
    };

    await expect(methods.get('omnia/submitPay')!(submitParams)).rejects.toThrow(/transport down/);
    // The delivery failed, so nothing was paid: no state advance, no consumed
    // prepared package.
    expect(context.channels.get(channel.channelId)!.currentSequence).toBe(1);
    expect(context.channels.get(channel.channelId)!.balances).toEqual({
      alice: atoms('600'),
      bob: atoms('400'),
    });
    expect(context.preparedPay!.has('prep-r2-host-5')).toBe(true);

    // OMN-145 retry: the same prepared package can now be delivered.
    failSends = false;
    const retried = await methods.get('omnia/submitPay')!(submitParams);
    expect(retried).toMatchObject({ success: true, channelId: channel.channelId, sequence: 2 });
    expect(sent).toHaveLength(1);
    expect(context.channels.get(channel.channelId)!.currentSequence).toBe(2);
  }, 60_000);
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-HOST-4: prepared submissions must take the target channel's lock
// ─────────────────────────────────────────────────────────────────────────────
describe('R2-HOST-4 submit* locking', () => {
  async function settleScenario(getTip: () => Promise<{ block: number }>) {
    const alice = signing('host4-alice');
    const bob = signing('host4-bob', BOB_SEED, { OMNIA_LOCAL_ADDRESS_INDEX: '1' });
    const channel = makeChannel(alice.publicKeyDigest, bob.publicKeyDigest);

    let onMessage: ((msg: any) => void) | undefined;
    const peer = {
      pubkey: 'bob',
      channelId: channel.channelId,
      sendMessage: jest.fn(async (msg: any) => {
        if (msg.type === 'SETTLEMENT_PROPOSAL') {
          const digest = Buffer.from(String(msg.payload.digestHex).replace(/^0x/, ''), 'hex');
          const signature = await bob.signer.sign(digest, { addressIndex: 1, l1: 5, l2: 0 });
          setTimeout(() => onMessage?.({
            type: 'ACK',
            channelId: msg.channelId,
            nonce: msg.nonce,
            payload: { partyId: 'bob', signature: hex(signature) },
          }), 0);
        }
      }),
      onMessage: jest.fn((cb: (msg: any) => void) => {
        onMessage = cb;
        return () => { onMessage = undefined; };
      }),
      onReconnected: jest.fn(() => () => {}),
      disconnect: jest.fn(),
      isConnected: jest.fn(() => true),
    };
    const chain = {
      submitTransaction: jest.fn(async () => ({ success: true, txpowid: 'tx-settle' })),
      getTip,
      getTransaction: async (txpowid: string) => ({ txpowid, block: 41, inputs: [], outputs: [] }),
    };
    const context = {
      channels: new Map([[channel.channelId, channel]]),
      preparedSettle: new Map(),
      operations: operationsStub(),
      signer: alice.signer,
      leaseProvider: alice.leaseProvider,
      chainProvider: chain,
      localParticipant: { partyId: 'alice', publicKeyDigest: alice.publicKeyDigest, addressIndex: 0 },
      custodyMode: 'self',
      swarm: { connectToPeer: jest.fn(async () => peer) },
    } as unknown as HostApiContext;
    const methods = createHostMethods(context);

    const prepareAndSign = async () => {
      const prepared = await methods.get('omnia/prepareSettle')!({
        operationId: 'prep-r2-host-4',
        channelId: channel.channelId,
      });
      const requests = (prepared as any).requests;
      const indices = { addressIndex: 0, l1: 5, l2: 0 };
      const intentSignature = await alice.signer.sign(signRequestPayload(requests.intent), indices);
      const settlementSignature = await alice.signer.sign(requests.settlement.digest, indices);
      return {
        operationId: 'submit-r2-host-4',
        preparedOperationId: 'prep-r2-host-4',
        intentSignature: hex(intentSignature),
        settlementSignature: hex(settlementSignature),
        settlementIndices: indices,
        broadcastProofs: { coinProofs: ['0x01'], scriptProofs: ['0x02'] },
      };
    };
    return { alice, bob, channel, context, methods, prepareAndSign };
  }

  it('submitSettle holds the channel lock across its awaits (a concurrent pay cannot run and be reverted)', async () => {
    let releaseTip!: () => void;
    const tipGate = new Promise<void>((resolve) => { releaseTip = resolve; });
    let reachedGate = false;
    const scenario = await settleScenario(async () => {
      reachedGate = true;
      await tipGate;
      return { block: 42 };
    });
    const { channel, context, methods, prepareAndSign } = scenario;
    const submitParams = await prepareAndSign();

    const submitPromise = methods.get('omnia/submitSettle')!(submitParams);
    await waitFor(() => reachedGate, 30_000);

    // While the settlement is inside its critical section, a concurrent pay
    // must not be able to enter its own.
    const payOutcome = methods.get('omnia/pay')!({
      operationId: 'pay-r2-host-4',
      channelId: channel.channelId,
      amount: '10',
    }).then(() => 'applied' as const, () => 'refused' as const);

    try {
      const race = await Promise.race([
        payOutcome,
        delay(1_500).then(() => 'blocked' as const),
      ]);
      expect(race).toBe('blocked');
    } finally {
      releaseTip();
    }

    const submitted = await submitPromise;
    expect(submitted).toMatchObject({ success: true, channelId: channel.channelId });
    // Once the settlement has closed the channel the queued pay is refused
    // outright — it never applied a state the settlement then overwrote.
    expect(await payOutcome).toBe('refused');
    expect(context.channels.get(channel.channelId)!.currentSequence).toBe(1);
  }, 90_000);
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-HOST-7: submitSplice must consult the consumed-signing-leaf registry
// ─────────────────────────────────────────────────────────────────────────────
describe('R2-HOST-7 submitSplice leaf registry', () => {
  it('rejects a splice whose leaf already signed a different digest', async () => {
    const alice = signing('host7');
    const channel = makeChannel(alice.publicKeyDigest, '0x' + 'bb'.repeat(32));
    const additionalAddress = 'Mx' + 'aa'.repeat(20);
    const chain = {
      getCoin: jest.fn(async (coinId: string) => ({
        coinid: coinId,
        amount: '500',
        address: additionalAddress,
        tokenid: '0x00',
        spent: false,
        created: '1',
      })),
    };
    const context = {
      channels: new Map([[channel.channelId, channel]]),
      preparedSplice: new Map(),
      spliceAcceptances: new Map(),
      operations: operationsStub(),
      signer: alice.signer,
      leaseProvider: alice.leaseProvider,
      chainProvider: chain,
      localParticipant: { partyId: 'alice', publicKeyDigest: alice.publicKeyDigest, addressIndex: 0 },
      custodyMode: 'self',
      consumedSigningLeaves: new Map<string, string>(),
      swarm: { connectToPeer: jest.fn() },
    } as unknown as HostApiContext;
    const methods = createHostMethods(context);

    const prepared = await methods.get('omnia/prepareSpliceIn')!({
      operationId: 'prep-r2-host-7',
      channelId: channel.channelId,
      additionalCoinId: '0x' + '99'.repeat(32),
      additionalAmount: '500',
      additionalCoinAddress: additionalAddress,
      newBalances: { alice: '900', bob: '600' },
    });
    expect(prepared).toMatchObject({ success: true, status: 'signature-required' });
    const requests = (prepared as any).requests;
    const updateIndices = { addressIndex: 0, l1: 1, l2: 0 };
    const settlementIndices = { addressIndex: 0, l1: 2, l2: 0 };
    const spliceIndices = { addressIndex: 0, l1: 3, l2: 0 };
    // Another submission already burned the splice leaf for a different digest.
    context.consumedSigningLeaves!.set('0:3:0', 'de'.repeat(32));

    const intentSignature = await alice.signer.sign(signRequestPayload(requests.quiesce.intent), updateIndices);
    const updateSignature = await alice.signer.sign(requests.quiesce.update.digest, updateIndices);
    const settlementSignature = await alice.signer.sign(requests.quiesce.settlement.digest, settlementIndices);
    const spliceIntentSignature = await alice.signer.sign(signRequestPayload(requests.splice.intent), spliceIndices);
    const spliceSignature = await alice.signer.sign(requests.splice.chain.digest, spliceIndices);

    await expect(methods.get('omnia/submitSplice')!({
      operationId: 'submit-r2-host-7',
      preparedOperationId: 'prep-r2-host-7',
      quiesceIntentSignature: hex(intentSignature),
      quiesceUpdateSignature: hex(updateSignature),
      quiesceSettlementSignature: hex(settlementSignature),
      quiesceUpdateIndices: updateIndices,
      quiesceSettlementIndices: settlementIndices,
      spliceIntentSignature: hex(spliceIntentSignature),
      spliceSignature: hex(spliceSignature),
      spliceIndices,
      coinProofsHex: ['0x010203'],
      scriptProofsHex: ['0x040506'],
    })).rejects.toThrow(/already used for a different digest/);
  }, 90_000);
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-HOST-9: closeChannel needs chain evidence, not a status flip
// ─────────────────────────────────────────────────────────────────────────────
describe('R2-HOST-9 closeChannel evidence', () => {
  it('leaves an unproven close closing and closes only at confirmation depth', async () => {
    const channel: OmniaChannel = {
      ...makeChannel('0x' + 'aa'.repeat(32), '0x' + 'bb'.repeat(32)),
      status: 'closing_mutual',
      unilateralClose: {
        channelId: '0x' + 'ab'.repeat(32),
        sequence: 1,
        updateTxHex: '0x00',
        settlementTxHex: '0x00',
        contestStartBlock: 1,
        contestDeadlineBlock: 257,
        status: 'settlement_broadcast',
        settlementTxpowId: 'tx-close',
      },
    };
    let txBlock = 100;
    const chain = {
      getTip: async () => ({ block: 100 }),
      getTransaction: async (txpowid: string) => ({ txpowid, block: txBlock }),
      getCoin: async (coinId: string) => ({
        coinid: coinId, amount: '1000', address: channel.fundingAddress,
        tokenid: '0x00', spent: true, created: '1',
      }),
    };
    const context = {
      channels: new Map([[channel.channelId, channel]]),
      operations: operationsStub(),
      chainProvider: chain,
      custodyMode: 'self',
      // Mutation methods are only registered when signing material is present.
      signer: { publicKeyDigest: '0x' + 'aa'.repeat(32), sign: jest.fn() } as any,
      leaseProvider: { reserveKeyUse: jest.fn(), commitKeyUse: jest.fn(), burnReservation: jest.fn() } as any,
    } as unknown as HostApiContext;
    const methods = createHostMethods(context);
    const close = methods.get('omnia/closeChannel')!;

    // Included at depth 0: still a claim, not a close.
    const unproven = await close({ operationId: 'close-1', channelId: channel.channelId });
    expect(unproven).toMatchObject({
      success: false,
      channelId: channel.channelId,
      closed: false,
      errorCode: 'CLOSE_UNCONFIRMED',
    });
    expect(context.channels.get(channel.channelId)!.status).toBe('closing_mutual');

    // Reaching depth closes it.
    txBlock = 90;
    const proven = await close({ operationId: 'close-2', channelId: channel.channelId });
    expect(proven).toMatchObject({ success: true, closed: true, status: 'closed' });
    expect(context.channels.get(channel.channelId)!.status).toBe('closed');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-HOST-3: pending closes are durable and are resumed on startup
// ─────────────────────────────────────────────────────────────────────────────
describe('R2-HOST-3 durable pending closes', () => {
  it('resumes a pending settlement from the host store after a restart', async () => {
    const dbPath = `${os.tmpdir()}/omnia-r2-host-3-host-${suffix}.sqlite`;
    const channel = {
      ...makeChannel('0x' + 'aa'.repeat(32), '0x' + 'bb'.repeat(32)),
      status: 'closing_mutual' as const,
    };

    // The previous process recorded the broadcast settlement before it died.
    const before = new SyncSqliteStore(dbPath);
    new PersistentMap(before, HOST_NAMESPACES.pendingSettlements).set(channel.channelId, {
      channelId: channel.channelId,
      txpowId: 'tx-pending',
      fundingCoinId: channel.fundingCoinId,
      outputs: [{ address: '0x' + '44'.repeat(32), amount: atoms('600') }],
      minConfirmations: 1,
      broadcastAt: 1_000,
      observedInclusion: false,
    });
    before.close();

    // A restart opens the same durable state.
    const reopened = new SyncSqliteStore(dbPath);
    const channelStore = new Map([[channel.channelId, channel as OmniaChannel]]);
    const chain = {
      getTip: async () => ({ block: 100 }),
      getTransaction: async (txpowid: string) => ({ txpowid, block: 90, inputs: [], outputs: [] }),
      getCoin: async (coinId: string) => ({
        coinid: coinId, amount: '1000', address: channel.fundingAddress,
        tokenid: '0x00', spent: false, created: '1',
      }),
      getCoins: async () => [],
      close: jest.fn(),
    };
    const host = createOmniaHost({
      port: 0,
      host: '127.0.0.1',
      dbPath,
      chainRpcUrl: 'http://127.0.0.1:9005',
      wsPath: '/rpc',
      readOnly: false,
      serviceType: 'omnia-router',
    }, {
      observe: false,
      channelStore,
      hostStateStore: reopened,
      chainAdapter: chain as any,
      chainProvider: chain as any,
      operationStore: { close: jest.fn() } as any,
      swarm: {
        advertise: jest.fn(),
        connectToPeer: jest.fn(),
        listenForChannels: jest.fn(() => jest.fn()),
        broadcast: jest.fn(),
        close: jest.fn(async () => undefined),
      } as any,
    });

    try {
      await host.start();
      await waitFor(() => channelStore.get(channel.channelId)?.status === 'closed', 5_000);
      // Reconciled from durable state: the pending record is consumed.
      const after = new PersistentMap(reopened, HOST_NAMESPACES.pendingSettlements);
      expect(after.has(channel.channelId)).toBe(false);
    } finally {
      await host.close();
      reopened.close();
    }
  }, 60_000);

  it('records an unconfirmed settlement durably so a later process can reconcile it', async () => {
    const dbPath = `${os.tmpdir()}/omnia-r2-host-3-store-${suffix}.sqlite`;
    const store = new SyncSqliteStore(dbPath);
    const pending = new PersistentMap<any>(store, HOST_NAMESPACES.pendingSettlements);

    const alice = signing('host3-alice');
    const bob = signing('host3-bob', BOB_SEED, { OMNIA_LOCAL_ADDRESS_INDEX: '1' });
    const channel = makeChannel(alice.publicKeyDigest, bob.publicKeyDigest);
    let txBlock = 42; // depth 0 against tip 42: included, not confirmed
    let onMessage: ((msg: any) => void) | undefined;
    const peer = {
      pubkey: 'bob',
      channelId: channel.channelId,
      sendMessage: jest.fn(async (msg: any) => {
        if (msg.type !== 'SETTLEMENT_PROPOSAL') return;
        const digest = Buffer.from(String(msg.payload.digestHex).replace(/^0x/, ''), 'hex');
        const signature = await bob.signer.sign(digest, { addressIndex: 1, l1: 5, l2: 0 });
        setTimeout(() => onMessage?.({
          type: 'ACK', channelId: msg.channelId, nonce: msg.nonce,
          payload: { partyId: 'bob', signature: hex(signature) },
        }), 0);
      }),
      onMessage: jest.fn((cb: (msg: any) => void) => {
        onMessage = cb;
        return () => { onMessage = undefined; };
      }),
      onReconnected: jest.fn(() => () => {}),
      disconnect: jest.fn(),
      isConnected: jest.fn(() => true),
    };
    const chain = {
      submitTransaction: jest.fn(async () => ({ success: true, txpowid: 'tx-durable' })),
      getTip: async () => ({ block: 42 }),
      getTransaction: async (txpowid: string) => ({ txpowid, block: txBlock, inputs: [], outputs: [] }),
    };
    const context = {
      channels: new Map([[channel.channelId, channel]]),
      preparedSettle: new Map(),
      pendingSettlements: pending,
      operations: operationsStub(),
      signer: alice.signer,
      leaseProvider: alice.leaseProvider,
      chainProvider: chain,
      localParticipant: { partyId: 'alice', publicKeyDigest: alice.publicKeyDigest, addressIndex: 0 },
      custodyMode: 'self',
      swarm: { connectToPeer: jest.fn(async () => peer) },
    } as unknown as HostApiContext;
    const methods = createHostMethods(context);

    const prepared = await methods.get('omnia/prepareSettle')!({
      operationId: 'prep-r2-host-3',
      channelId: channel.channelId,
    });
    const requests = (prepared as any).requests;
    const indices = { addressIndex: 0, l1: 5, l2: 0 };
    const intentSignature = await alice.signer.sign(signRequestPayload(requests.intent), indices);
    const settlementSignature = await alice.signer.sign(requests.settlement.digest, indices);

    const submitted = await methods.get('omnia/submitSettle')!({
      operationId: 'submit-r2-host-3',
      preparedOperationId: 'prep-r2-host-3',
      intentSignature: hex(intentSignature),
      settlementSignature: hex(settlementSignature),
      settlementIndices: indices,
      broadcastProofs: { coinProofs: ['0x01'], scriptProofs: ['0x02'] },
    });
    expect(submitted).toMatchObject({ success: true, confirmed: false, status: 'closing_mutual' });

    // A *fresh* store handle over the same file sees the record: it is not
    // process memory.
    const reopened = new SyncSqliteStore(dbPath);
    const reread = new PersistentMap<any>(reopened, HOST_NAMESPACES.pendingSettlements);
    expect(reread.get(channel.channelId)).toMatchObject({ txpowId: 'tx-durable' });
    reopened.close();

    // The next process's reconciler closes the channel on chain truth.
    txBlock = 40; // depth 2
    const reconciled = await reconcilePendingCloses(context);
    expect(reconciled.settled).toContain(channel.channelId);
    expect(context.channels.get(channel.channelId)!.status).toBe('closed');
    store.close();
  }, 90_000);
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-HOST-6: the acceptor requires factory-close confirmation depth
// ─────────────────────────────────────────────────────────────────────────────
describe('R2-HOST-6 acceptor factory close depth', () => {
  it('keeps a spent-but-unconfirmed factory close closing and finalises it at depth', async () => {
    const alice = signing('host6');
    const aliceParticipant: FactoryParticipant = {
      partyId: 'alice',
      publicKeyDigest: alice.publicKeyDigest,
      addressIndex: 0,
      contributionAmount: 600n,
      settlementAddress: '0x' + 'a1'.repeat(32),
    };
    const bobParticipant: FactoryParticipant = {
      partyId: 'bob',
      publicKeyDigest: '0x' + 'bb'.repeat(32),
      addressIndex: 1,
      contributionAmount: 400n,
      settlementAddress: '0x' + 'b2'.repeat(32),
    };
    const factory = {
      factoryId: 'r2-host-6-factory',
      participants: [aliceParticipant, bobParticipant],
      totalValue: 1000n,
      tokenId: '0x00',
      tokenScale: 0,
      allocations: { alice: 600n, bob: 400n },
      virtualChannels: [],
      currentSequence: 1,
      status: 'active',
      stateLog: [],
      fundingScript: 'RETURN TRUE',
      fundingAddress: '0x' + '11'.repeat(32),
      fundingCoinId: '0x' + '33'.repeat(32),
      pendingSignatures: {},
    } as unknown as ChannelFactory;
    const factories = new Map([[factory.factoryId, factory]]);

    let txBlock = 100; // tip is 100: the close tx is included at depth 0
    const chain = {
      getTip: async () => ({ block: 100 }),
      getTransaction: async (txpowid: string) => ({ txpowid, block: txBlock, inputs: [], outputs: [] }),
      getCoin: async (coinId: string) => ({
        coinid: coinId, amount: '1000', address: factory.fundingAddress,
        tokenid: '0x00', spent: true, created: '1',
      }),
      getCoins: async () => [],
      broadcastTxPoW: jest.fn(),
      close: jest.fn(),
    };

    let listener: ((peer: any, msg: any) => void) | undefined;
    const host = createOmniaHost({
      port: 0,
      host: '127.0.0.1',
      dbPath: `${os.tmpdir()}/omnia-r2-host-6-${suffix}.sqlite`,
      chainRpcUrl: 'http://127.0.0.1:9005',
      wsPath: '/rpc',
      readOnly: false,
      serviceType: 'omnia-router',
    }, {
      observe: false,
      channelStore: new Map(),
      factories,
      signer: alice.signer,
      leaseProvider: alice.leaseProvider,
      localParticipant: { partyId: 'alice', publicKeyDigest: alice.publicKeyDigest, addressIndex: 0 },
      chainAdapter: chain as any,
      chainProvider: chain as any,
      operationStore: { close: jest.fn() } as any,
      swarm: {
        advertise: jest.fn(),
        connectToPeer: jest.fn(),
        listenForChannels: jest.fn((cb: (peer: any, msg: any) => void) => {
          listener = cb;
          return jest.fn();
        }),
        broadcast: jest.fn(),
        close: jest.fn(async () => undefined),
      } as any,
      controlServer: { listen: jest.fn(async () => undefined), close: jest.fn(async () => undefined) },
    });

    const peer = {
      pubkey: 'bob',
      channelId: factory.factoryId,
      sendMessage: jest.fn(async () => undefined),
      onMessage: jest.fn(() => () => {}),
      onReconnected: jest.fn(() => () => {}),
      disconnect: jest.fn(),
      isConnected: jest.fn(() => true),
    };
    try {
      await host.start();
      expect(listener).toBeDefined();
      const closeMessage = (nonce: number) => ({
        type: 'FACTORY_CLOSE_FINALIZED',
        channelId: factory.factoryId,
        nonce,
        payload: {
          factoryId: factory.factoryId,
          txId: 'tx-factory-close',
          settlementTxHex: '0x' + 'aa'.repeat(8),
          finalAllocations: { alice: 600n, bob: 400n },
        },
      });

      // Spent coin, but the settlement is only at depth 0.
      listener!(peer, closeMessage(1));
      await waitFor(() => factories.get(factory.factoryId)!.status !== 'active', 5_000);
      expect(factories.get(factory.factoryId)!.status).toBe('closing');

      // Same claim once the settlement has depth.
      txBlock = 90;
      listener!(peer, closeMessage(2));
      await waitFor(() => factories.get(factory.factoryId)!.status === 'closed', 5_000);
    } finally {
      await host.close();
    }
  }, 60_000);
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-HOST-10: a prepared splice must not be submitted once the channel moved
// ─────────────────────────────────────────────────────────────────────────────
describe('R2-HOST-10 submitSplice staleness', () => {
  it('refuses a prepared splice after a concurrent state moved the channel, before any proposal is sent', async () => {
    const alice = signing('host10-alice');
    const bob = signing('host10-bob', BOB_SEED);
    const additionalAddress = 'Mx' + 'aa'.repeat(20);
    const channel: OmniaChannel = {
      ...makeChannel(alice.publicKeyDigest, bob.publicKeyDigest),
      channelId: '0x' + 'a1'.repeat(32),
    };

    let onMessage: ((msg: any) => void) | undefined;
    const proposals: any[] = [];
    const peer = {
      pubkey: bob.publicKeyDigest,
      channelId: channel.channelId,
      sendMessage: jest.fn(async (msg: any) => {
        if (msg.type !== 'SPLICE_PROPOSAL') return;
        const proposal = msg.payload.proposal;
        proposals.push(proposal);
        if (!verifyChannelSignature(
          proposal.proposerSignature,
          computeSpliceTxDigest(proposal.spliceTxDraft),
          alice.publicKeyDigest,
        )) {
          setTimeout(() => onMessage?.({
            type: 'ERROR', channelId: msg.channelId, nonce: msg.nonce,
            payload: { error: 'Splice proposal proposer signature is invalid' },
          }), 0);
          return;
        }
        const indices = { addressIndex: 0, l1: 0, l2: 0 };
        const signature = await bob.signer.sign(computeSpliceTxDigest(proposal.spliceTxDraft), indices);
        setTimeout(() => onMessage?.({
          type: 'SPLICE_ACCEPT',
          channelId: msg.channelId,
          nonce: msg.nonce,
          payload: {
            acceptance: {
              spliceId: proposal.spliceId,
              channelId: channel.channelId,
              acceptorPublicKeyDigest: bob.publicKeyDigest,
              acceptorSignature: signature,
              acceptorReservationId: '',
              acceptorSigningIndices: indices,
              acceptedAt: Date.now(),
            },
          },
        }), 0);
      }),
      onMessage: jest.fn((cb: (msg: any) => void) => {
        onMessage = cb;
        return () => { onMessage = undefined; };
      }),
      onReconnected: jest.fn(() => () => {}),
      disconnect: jest.fn(),
      isConnected: jest.fn(() => true),
    };
    const successorCoinId = '0x' + '77'.repeat(32);
    const chain = {
      broadcastTxPoW: jest.fn(async () => ({ success: true, txpowid: 'tx-splice' })),
      getCoins: jest.fn(async () => [{
        coinid: successorCoinId,
        amount: '1500',
        address: channel.fundingAddress,
        tokenid: '0x00',
        spent: false,
        created: '1',
      }]),
      getTip: jest.fn(async () => ({ block: 100 })),
      getTransaction: jest.fn(async (txpowid: string) => ({
        txpowid,
        inputs: [{ coinId: channel.fundingCoinId }],
        outputs: [{ coinId: successorCoinId, address: channel.fundingAddress, amount: '1500', tokenId: '0x00' }],
      })),
      getCoin: jest.fn(async (coinId: string) => ({
        coinid: coinId,
        amount: '500',
        address: additionalAddress,
        tokenid: '0x00',
        spent: false,
        created: '1',
      })),
    };
    const context = {
      channels: new Map([[channel.channelId, channel]]),
      preparedSplice: new Map(),
      spliceAcceptances: new Map(),
      operations: operationsStub(),
      signer: alice.signer,
      leaseProvider: alice.leaseProvider,
      chainProvider: chain,
      localParticipant: { partyId: 'alice', publicKeyDigest: alice.publicKeyDigest, addressIndex: 0 },
      custodyMode: 'self',
      swarm: { connectToPeer: jest.fn(async () => peer) },
    } as unknown as HostApiContext;
    const methods = createHostMethods(context);

    const prepared = await methods.get('omnia/prepareSpliceIn')!({
      operationId: 'prep-r2-host-10',
      channelId: channel.channelId,
      additionalCoinId: '0x' + '99'.repeat(32),
      additionalAmount: '500',
      additionalCoinAddress: additionalAddress,
      // The prepared quiesce update is sequence 2 with the 600/400 split.
      newBalances: { alice: '900', bob: '600' },
    });
    expect(prepared).toMatchObject({ success: true, status: 'signature-required' });
    const requests = (prepared as any).requests;
    const updateIndices = { addressIndex: 0, l1: 1, l2: 0 };
    const settlementIndices = { addressIndex: 0, l1: 2, l2: 0 };
    const spliceIndices = { addressIndex: 0, l1: 3, l2: 0 };
    const quiesceIntentSignature = await alice.signer.sign(signRequestPayload(requests.quiesce.intent), updateIndices);
    const quiesceUpdateSignature = await alice.signer.sign(requests.quiesce.update.digest, updateIndices);
    const quiesceSettlementSignature = await alice.signer.sign(requests.quiesce.settlement.digest, settlementIndices);
    const spliceIntentSignature = await alice.signer.sign(signRequestPayload(requests.splice.intent), spliceIndices);
    const spliceSignature = await alice.signer.sign(requests.splice.chain.digest, spliceIndices);

    // A concurrent co-signed update took sequence 2 with a different split, so
    // the prepared quiesce update would re-use that sequence.
    context.channels.set(channel.channelId, {
      ...channel,
      currentSequence: 2,
      balances: { alice: atoms('500'), bob: atoms('500') },
    });

    await expect(methods.get('omnia/submitSplice')!({
      operationId: 'submit-r2-host-10',
      preparedOperationId: 'prep-r2-host-10',
      quiesceIntentSignature: hex(quiesceIntentSignature),
      quiesceUpdateSignature: hex(quiesceUpdateSignature),
      quiesceSettlementSignature: hex(quiesceSettlementSignature),
      quiesceUpdateIndices: updateIndices,
      quiesceSettlementIndices: settlementIndices,
      spliceIntentSignature: hex(spliceIntentSignature),
      spliceSignature: hex(spliceSignature),
      spliceIndices,
      coinProofsHex: ['0x010203'],
      scriptProofsHex: ['0x040506'],
    })).rejects.toThrow(/Prepared splice is stale/);

    // Refused before the peer was asked and before the channel was touched.
    expect(proposals).toHaveLength(0);
    expect(context.preparedSplice!.has('prep-r2-host-10')).toBe(false);
    expect(context.channels.get(channel.channelId)).toMatchObject({
      currentSequence: 2,
      balances: { alice: atoms('500'), bob: atoms('500') },
    });
    expect(chain.broadcastTxPoW).not.toHaveBeenCalled();
  }, 60_000);
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-HOST-11: the splice replay shortcut must validate peer and channel first
// ─────────────────────────────────────────────────────────────────────────────
describe('R2-HOST-11 splice replay validation', () => {
  it('answers a replayed splice only for the counterparty on the channel it was accepted for', async () => {
    const alice = signing('host11-alice');
    const bobDigest = '0x' + 'bb'.repeat(32);
    const carolDigest = '0x' + 'cc'.repeat(32);
    const attackerDigest = '0x' + '99'.repeat(32);
    const channelA: OmniaChannel = {
      ...makeChannel(alice.publicKeyDigest, bobDigest),
      channelId: '0x' + 'a1'.repeat(32),
    };
    const channelB: OmniaChannel = {
      ...makeChannel(alice.publicKeyDigest, carolDigest),
      channelId: '0x' + 'b1'.repeat(32),
    };
    const spliceId = 'splice-r2-host-11';
    // The acceptance this host produced for channel A.
    const acceptance = {
      spliceId,
      channelId: channelA.channelId,
      acceptorPublicKeyDigest: alice.publicKeyDigest,
      acceptorSignature: Uint8Array.from([1, 2, 3]),
      acceptorReservationId: 'reservation',
      acceptorSigningIndices: { addressIndex: 0, l1: 0, l2: 0 },
      acceptedAt: 1_000,
    };

    let listener: ((peer: any, msg: any) => void) | undefined;
    const chain = {
      getTip: async () => ({ block: 100 }),
      getCoin: async () => null,
      getCoins: async () => [],
      broadcastTxPoW: jest.fn(),
      close: jest.fn(),
    };
    const host = createOmniaHost({
      port: 0,
      host: '127.0.0.1',
      dbPath: `${os.tmpdir()}/omnia-r2-host-11-${suffix}.sqlite`,
      chainRpcUrl: 'http://127.0.0.1:9005',
      wsPath: '/rpc',
      readOnly: false,
      serviceType: 'omnia-router',
    }, {
      observe: false,
      channelStore: new Map([[channelA.channelId, channelA], [channelB.channelId, channelB]]),
      spliceAcceptances: new Map([[spliceId, acceptance]]),
      signer: alice.signer,
      leaseProvider: alice.leaseProvider,
      localParticipant: { partyId: 'alice', publicKeyDigest: alice.publicKeyDigest, addressIndex: 0 },
      chainAdapter: chain as any,
      chainProvider: chain as any,
      operationStore: { close: jest.fn() } as any,
      controlServer: { listen: jest.fn(async () => undefined), close: jest.fn(async () => undefined) },
      swarm: {
        advertise: jest.fn(),
        connectToPeer: jest.fn(),
        listenForChannels: jest.fn((cb: (peer: any, msg: any) => void) => {
          listener = cb;
          return jest.fn();
        }),
        broadcast: jest.fn(),
        close: jest.fn(async () => undefined),
      } as any,
    });

    const peerStub = (pubkey: string) => ({
      pubkey,
      sendMessage: jest.fn(async () => undefined),
      onMessage: jest.fn(() => () => {}),
      onReconnected: jest.fn(() => () => {}),
      disconnect: jest.fn(),
      isConnected: jest.fn(() => true),
    });
    const replay = (channelId: string, nonce: number) => ({
      type: 'SPLICE_PROPOSAL',
      channelId,
      nonce,
      payload: { proposal: { spliceId, channelId } },
    });

    try {
      await host.start();
      expect(listener).toBeDefined();

      // A peer that is not the counterparty of channel A must not be handed the
      // stored acceptance.
      const attacker = peerStub(attackerDigest);
      listener!(attacker, replay(channelA.channelId, 1));
      await waitFor(() => attacker.sendMessage.mock.calls.length === 1, 5_000);
      const attackerReply = attacker.sendMessage.mock.calls[0][0];
      expect(attackerReply.type).toBe('ERROR');
      expect(String(attackerReply.payload.error)).toMatch(/counterparty/);

      // The channel's counterparty still gets the idempotent retry answer.
      const bobPeer = peerStub(bobDigest);
      listener!(bobPeer, replay(channelA.channelId, 2));
      await waitFor(() => bobPeer.sendMessage.mock.calls.length === 1, 5_000);
      const bobReply = bobPeer.sendMessage.mock.calls[0][0];
      expect(bobReply.type).toBe('SPLICE_ACCEPT');
      expect(bobReply.payload.acceptance).toMatchObject({ spliceId, channelId: channelA.channelId });

      // The same spliceId reused against another channel is not an answer to
      // that request, even from that channel's own counterparty.
      const carolPeer = peerStub(carolDigest);
      listener!(carolPeer, replay(channelB.channelId, 3));
      await waitFor(() => carolPeer.sendMessage.mock.calls.length === 1, 5_000);
      const carolReply = carolPeer.sendMessage.mock.calls[0][0];
      expect(carolReply.type).toBe('ERROR');
      expect(String(carolReply.payload.error)).toMatch(/different channel/);
    } finally {
      await host.close();
    }
  }, 60_000);
});
