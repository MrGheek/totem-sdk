/**
 * Round-2 durability findings (R2-CON-8, R2-CON-9, R2-CON-11).
 *
 * Each test is a regression probe: revert the corresponding source change and
 * the test goes red. Durability here always means the host's `SyncSqliteStore`
 * / `PersistentMap`; no test writes a second storage format.
 */

import os from 'node:os';
import { SyncSqliteStore } from '@totemsdk/storage/sqlite-sync';
import { amountToAtoms } from '@totemsdk/core';
import {
  DefaultEltooPaymentProgram,
  signRequestPayload,
  signState,
  type OmniaChannel,
} from '@totemsdk/omnia';
import { acceptFactory } from '@totemsdk/omnia-factory';
import type { SpliceAcceptance, SpliceProposal } from '@totemsdk/omnia-splice';
import { loadConfigFromEnv } from '../config.js';
import { createHostSigning } from '../signing.js';
import { createHostMethods, recoverPendingSplices, type HostApiContext } from '../api/methods.js';
import { createHostDurableStores } from '../stores/host-durable-stores.js';

jest.setTimeout(60_000);

const atoms = (value: string | number) => amountToAtoms(String(value));
const hex = (u8: Uint8Array) => '0x' + Buffer.from(u8).toString('hex');
const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
const ALICE_SEED = '0x' + 'ab'.repeat(32);
const BOB_SEED = '0x' + 'cd'.repeat(32);

function signing(name: string, seed = ALICE_SEED) {
  return createHostSigning(loadConfigFromEnv({
    OMNIA_HOST_SEED: seed,
    OMNIA_HOST_DB: `${os.tmpdir()}/omnia-r2-con-${name}-${suffix}.sqlite`,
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
      { partyId: 'alice', publicKeyDigest: alicePkd, addressIndex: 0 },
      { partyId: 'bob', publicKeyDigest: bobPkd, addressIndex: 0 },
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

// ─────────────────────────────────────────────────────────────────────────────
// R2-CON-9: the durable factory store is constructed and written
// ─────────────────────────────────────────────────────────────────────────────
describe('R2-CON-9 durable factory record', () => {
  it('persists the factory through the durable store and keeps it across a restart', async () => {
    const dbPath = `${os.tmpdir()}/omnia-r2-con-factory-${suffix}.sqlite`;
    const alice = signing('factory', ALICE_SEED);
    const bob = signing('factory-bob', BOB_SEED);
    const bobBundle = { leaseProvider: bob.leaseProvider, signer: bob.signer };

    let onMessage: ((msg: any) => void) | undefined;
    const peer = {
      pubkey: 'bob',
      channelId: 'factory',
      sendMessage: jest.fn(async (msg: any) => {
        if (msg.type === 'FACTORY_PROPOSAL') {
          const accepted = await acceptFactory(msg.payload.factory, bobBundle);
          setTimeout(() => onMessage?.({
            type: 'FACTORY_ACCEPT',
            channelId: accepted.factoryId,
            nonce: msg.nonce,
            payload: { factory: accepted },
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

    const kv = new SyncSqliteStore(dbPath);
    const stores = createHostDurableStores(kv);
    const context = {
      channels: new Map(),
      factories: new Map(),
      preparedFactory: new Map(),
      factoryStore: stores.factoryStore,
      operations: operationsStub(),
      localParticipant: { partyId: 'alice', publicKeyDigest: alice.publicKeyDigest, addressIndex: 0 },
      custodyMode: 'self',
      coordinator: true,
      swarm: { connectToPeer: jest.fn(async () => peer) },
    } as unknown as HostApiContext;

    const methods = createHostMethods(context);
    const prepared = await methods.get('omnia/prepareFactory')!({
      operationId: 'prep-factory-durable',
      participants: [
        { partyId: 'alice', publicKeyDigest: alice.publicKeyDigest, addressIndex: 0, contributionAmount: '600' },
        { partyId: 'bob', publicKeyDigest: bob.publicKeyDigest, addressIndex: 0, contributionAmount: '400' },
      ],
      tokenId: '0x00',
    });
    const requests = (prepared as any).requests;
    const indices = { addressIndex: 0, l1: 0, l2: 0 };
    const intentSignature = await alice.signer.sign(signRequestPayload(requests.intent), indices);
    const commitmentSignature = await alice.signer.sign(requests.commitment.digest, indices);

    await methods.get('omnia/submitFactory')!({
      operationId: 'submit-factory-durable',
      preparedOperationId: 'prep-factory-durable',
      intentSignature: hex(intentSignature),
      commitmentSignature: hex(commitmentSignature),
    });

    const factoryId = (prepared as any).factoryId as string;
    // Restart: a new handle on the same database must see the record.
    kv.close();
    const reopened = new SyncSqliteStore(dbPath);
    try {
      const restarted = createHostDurableStores(reopened);
      const factory = await restarted.factoryStore.getFactory(factoryId);
      expect(factory).toBeDefined();
      expect(factory!.status).toBe('active');
    } finally {
      reopened.close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-CON-9: splice acceptance records are durable
// ─────────────────────────────────────────────────────────────────────────────
describe('R2-CON-9 durable splice record', () => {
  it('keeps a finalized splice record across a restart', async () => {
    const dbPath = `${os.tmpdir()}/omnia-r2-con-splice-${suffix}.sqlite`;
    const proposal = {
      spliceId: 'splice-durable',
      channelId: '0x' + 'ab'.repeat(32),
      proposerPublicKeyDigest: '0x' + '11'.repeat(32),
      acceptorPublicKeyDigest: '0x' + '22'.repeat(32),
      params: { type: 'splice_out', newTotalValue: 900n, newBalances: {} },
      spliceTxDraft: {},
      proposedAt: 1,
    } as unknown as SpliceProposal;
    const acceptance = {
      spliceId: 'splice-durable',
      channelId: proposal.channelId,
      acceptorPublicKeyDigest: '0x' + '22'.repeat(32),
      acceptorSignature: '0xdead',
      acceptorReservationId: 'res-1',
    } as unknown as SpliceAcceptance;

    const kv = new SyncSqliteStore(dbPath);
    const stores = createHostDurableStores(kv);
    await stores.spliceStore.saveProposal(proposal);
    await stores.spliceStore.saveAcceptance(acceptance);
    await stores.spliceStore.markFinalized(proposal.spliceId);
    kv.close();

    const reopened = new SyncSqliteStore(dbPath);
    try {
      const restarted = createHostDurableStores(reopened);
      const record = await restarted.spliceStore.getSplice(proposal.spliceId);
      expect(record?.status).toBe('finalized');
      expect(record?.acceptance?.acceptorSignature).toBe('0xdead');
    } finally {
      reopened.close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-CON-8: recovery consumes the successor journal before clearing it
// ─────────────────────────────────────────────────────────────────────────────
describe('R2-CON-8 pending splice recovery', () => {
  const successorCoinId = '0x' + '77'.repeat(32);
  const txpowId = '0x' + '88'.repeat(32);

  it('records the successor and clears the journal only after it is durable', async () => {
    const dbPath = `${os.tmpdir()}/omnia-r2-con-recovery-${suffix}.sqlite`;
    const alice = signing('recovery', ALICE_SEED);
    const bob = signing('recovery-bob', BOB_SEED);
    const channel = makeChannel(alice.publicKeyDigest, bob.publicKeyDigest);
    const kv = new SyncSqliteStore(dbPath);
    const stores = createHostDurableStores(kv);
    stores.pendingSplices.save({
      spliceId: 'splice-interrupted',
      channelId: channel.channelId,
      txHex: 'beef',
      txpowId,
      broadcastAt: 1,
      published: true,
      expected: {
        address: channel.fundingAddress,
        tokenId: channel.tokenId,
        amount: channel.totalValue.toString(),
      },
    });

    const chainProvider = {
      getCoins: async () => [{
        coinid: successorCoinId,
        amount: '1000',
        address: channel.fundingAddress,
        tokenid: channel.tokenId,
        spent: false,
        created: '1',
      }],
      getTip: async () => ({ block: 100 }),
      getTransaction: async () => ({
        txpowid: txpowId,
        inputs: [{ coinId: channel.fundingCoinId }],
        outputs: [{
          coinId: successorCoinId,
          address: channel.fundingAddress,
          amount: '1000',
          tokenId: channel.tokenId,
        }],
      }),
      broadcastTxPoW: async () => ({ success: true }),
    };
    const context = {
      channels: new Map([[channel.channelId, channel]]),
      pendingSplices: stores.pendingSplices,
      spliceStore: stores.spliceStore,
      operations: operationsStub(),
      chainProvider,
    } as unknown as HostApiContext;

    const results = await recoverPendingSplices(context);
    expect(results).toHaveLength(1);
    expect(results[0].status).toBe('active');
    const resumed = context.channels.get(channel.channelId)!;
    expect(resumed.status).toBe('active');
    expect(resumed.fundingCoinId).toBe(successorCoinId);
    expect(resumed.latestCoinId).toBe(successorCoinId);
    // The journal is cleared only because the successor was written first.
    expect(await stores.pendingSplices.list()).toEqual([]);
    kv.close();
  });

  it('keeps the journal when the successor cannot be recorded locally', async () => {
    const kv = new SyncSqliteStore(':memory:');
    const stores = createHostDurableStores(kv);
    stores.pendingSplices.save({
      spliceId: 'splice-orphan',
      channelId: 'channel-not-in-store',
      txHex: 'beef',
      txpowId,
      broadcastAt: 1,
      expected: { address: '0x' + 'aa'.repeat(32), tokenId: '0x00', amount: atoms('1000').toString() },
    });
    const context = {
      channels: new Map(),
      pendingSplices: stores.pendingSplices,
      operations: operationsStub(),
      chainProvider: {
        getCoins: async () => [{
          coinid: successorCoinId,
          amount: '1000',
          address: '0x' + 'aa'.repeat(32),
          tokenid: '0x00',
          spent: false,
          created: '1',
        }],
        getTip: async () => ({ block: 100 }),
        getTransaction: async () => ({
          txpowid: txpowId,
          inputs: [],
          outputs: [{
            coinId: successorCoinId,
            address: '0x' + 'aa'.repeat(32),
            amount: '1000',
            tokenId: '0x00',
          }],
        }),
        broadcastTxPoW: async () => ({ success: true }),
      },
    } as unknown as HostApiContext;

    const results = await recoverPendingSplices(context);
    expect(results[0].status).toBe('funding_pending');
    expect(results[0].error).toMatch(/not in the store/);
    expect((await stores.pendingSplices.list()).map((entry) => entry.spliceId))
      .toEqual(['splice-orphan']);
    kv.close();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-CON-11: consumed WOTS leaves are durable and enforced across submissions
// ─────────────────────────────────────────────────────────────────────────────
describe('R2-CON-11 consumed signing leaves', () => {
  async function cosignStateAck(
    bob: ReturnType<typeof createHostSigning>,
    channel: OmniaChannel,
    state: { sequence: number; balances: Record<string, bigint> },
  ) {
    const partial = await signState(
      { ...channel, localSigner: bob.signer } as OmniaChannel,
      { newSequence: state.sequence, newBalances: state.balances },
      bob.leaseProvider,
      bob.signer,
    );
    return { ok: true, counterpartyPartialState: partial, counterpartyClosePackage: partial.closePackage };
  }

  it('refuses a leaf used for a different digest, including after a restart', async () => {
    const dbPath = `${os.tmpdir()}/omnia-r2-con-leaves-${suffix}.sqlite`;
    const alice = signing('leaves', ALICE_SEED);
    const bob = signing('leaves-bob', BOB_SEED);
    const channel = makeChannel(alice.publicKeyDigest, bob.publicKeyDigest);

    let onMessage: ((msg: any) => void) | undefined;
    const peer = {
      pubkey: 'bob',
      channelId: channel.channelId,
      sendMessage: jest.fn(async (msg: any) => {
        if (msg.type !== 'STATE_UPDATE') return;
        const payload = await cosignStateAck(bob, channel, msg.payload);
        setTimeout(() => onMessage?.({
          type: 'ACK',
          channelId: msg.channelId,
          nonce: msg.nonce,
          payload,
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

    const kv = new SyncSqliteStore(dbPath);
    const stores = createHostDurableStores(kv);
    let context = {
      channels: new Map([[channel.channelId, channel]]),
      preparedPay: new Map(),
      operations: operationsStub(),
      signer: alice.signer,
      leaseProvider: alice.leaseProvider,
      chainProvider: {},
      localParticipant: { partyId: 'alice', publicKeyDigest: alice.publicKeyDigest, addressIndex: 0 },
      custodyMode: 'self',
      consumedSigningLeaves: stores.consumedSigningLeaves,
      swarm: { connectToPeer: jest.fn(async () => peer) },
    } as unknown as HostApiContext;

    const leafUpdate = { addressIndex: 0, l1: 1, l2: 0 };
    const leafSettlement = { addressIndex: 0, l1: 2, l2: 0 };
    async function submitPrepared(operationId: string, amount: string) {
      const methods = createHostMethods(context);
      const prepared = await methods.get('omnia/preparePay')!({
        operationId,
        channelId: channel.channelId,
        amount,
      });
      const requests = (prepared as any).requests;
      const intentSignature = await alice.signer.sign(signRequestPayload(requests.intent), leafUpdate);
      const updateSignature = await alice.signer.sign(requests.update.digest, leafUpdate);
      const settlementSignature = await alice.signer.sign(requests.settlement.digest, leafSettlement);
      return methods.get('omnia/submitPay')!({
        operationId: `${operationId}-submit`,
        preparedOperationId: operationId,
        intentSignature: hex(intentSignature),
        updateSignature: hex(updateSignature),
        updateIndices: leafUpdate,
        settlementSignature: hex(settlementSignature),
        settlementIndices: leafSettlement,
      });
    }

    await expect(submitPrepared('prep-leaf-1', '100')).resolves.toMatchObject({ success: true, sequence: 2 });
    const usedDigest = (context.consumedSigningLeaves as Map<string, string>).get('0:1:0');
    expect(usedDigest).toEqual(expect.stringMatching(/^[0-9a-f]{64}$/));

    // A second prepared payment reusing the same leaves must be refused before
    // anything is signed or sent: one leaf may only ever sign one digest.
    await expect(submitPrepared('prep-leaf-2', '50')).rejects.toThrow(/already used for a different digest/);

    // Restart: a fresh handle on the same database still knows the leaf.
    kv.close();
    const reopened = new SyncSqliteStore(dbPath);
    context = {
      ...context,
      preparedPay: new Map(),
      consumedSigningLeaves: createHostDurableStores(reopened).consumedSigningLeaves,
    } as unknown as HostApiContext;
    try {
      expect((context.consumedSigningLeaves as Map<string, string>).get('0:1:0')).toBe(usedDigest);
      await expect(submitPrepared('prep-leaf-3', '25')).rejects.toThrow(/already used for a different digest/);
    } finally {
      reopened.close();
    }
  });
});
