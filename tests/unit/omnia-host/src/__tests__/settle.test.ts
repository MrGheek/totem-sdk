/**
 * OMN-172 — a cooperative settle is closed by chain inclusion, not by broadcast.
 *
 * `omnia/settle`, `omnia/submitSettle` and `omnia/closeFactory` used to mark the
 * entity closed as soon as the transaction was submitted. The regression matrix:
 *   - broadcast without inclusion → closing_mutual / closing, not closed
 *   - inclusion at depth          → closed
 *   - a reorg removes the tx      → reopened (active), monitoring resumes
 */

import os from 'node:os';
import {
  DefaultEltooPaymentProgram,
  type OmniaChannel,
} from '@totemsdk/omnia';
import type { ChannelFactory } from '@totemsdk/omnia-factory';
import { loadConfigFromEnv } from '../config.js';
import { createHostSigning } from '../signing.js';
import {
  createHostMethods,
  reconcilePendingCloses,
  type HostApiContext,
} from '../api/methods.js';

jest.setTimeout(120_000);

const HEX_SEED = '0x' + 'ab'.repeat(32);
const dbPath = `${os.tmpdir()}/omnia-settle-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`;

function channelFor(signing: ReturnType<typeof createHostSigning>, bob: ReturnType<typeof createHostSigning>): OmniaChannel {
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
    totalValue: 1000n,
    parties: [
      { partyId: 'alice', publicKeyDigest: signing.publicKeyDigest, addressIndex: 0, settlementAddress: '0x' + '44'.repeat(32) },
      { partyId: 'bob', publicKeyDigest: bob.publicKeyDigest, addressIndex: 1, settlementAddress: '0x' + '55'.repeat(32) },
    ],
    balances: { alice: 600n, bob: 400n },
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

function operationStore() {
  return {
    get: () => undefined,
    create: () => ({ operationId: 'op', status: 'pending' }),
    transition: () => ({ operationId: 'op', status: 'committed' }),
    listByStatus: () => [],
  };
}

describe('OMN-172 cooperative settlement confirmation', () => {
  it('does not close a channel on broadcast, and closes it once included at depth', async () => {
    const signing = createHostSigning(loadConfigFromEnv({ OMNIA_HOST_SEED: HEX_SEED, OMNIA_HOST_DB: dbPath }));
    const bob = createHostSigning(loadConfigFromEnv({
      OMNIA_HOST_SEED: '0x' + 'cd'.repeat(32),
      OMNIA_HOST_DB: `${dbPath}.bob`,
      OMNIA_LOCAL_ADDRESS_INDEX: '1',
    }));
    const channel = channelFor(signing, bob);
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
            payload: { partyId: 'bob', signature: '0x' + Buffer.from(signature).toString('hex') },
          }), 0);
        }
      }),
      onMessage: jest.fn((cb: (msg: any) => void) => { onMessage = cb; return () => { onMessage = undefined; }; }),
      onReconnected: jest.fn(() => () => {}),
      disconnect: jest.fn(),
      isConnected: jest.fn(() => true),
    };

    // Broadcast succeeds, but the chain cannot yet prove inclusion.
    let tip: number | null = null;
    let settledBlock: number | null = null;
    const chainProvider = {
      submitTransaction: jest.fn(async () => ({ success: true, txpowid: 'tx-settle' })),
      getTip: jest.fn(async () => {
        if (tip === null) throw new Error('no tip yet');
        return { block: tip, hash: '0x' + '99'.repeat(32) };
      }),
      getTransaction: jest.fn(async (txpowid: string) => (
        settledBlock === null ? null : { txpowid, block: settledBlock, inputs: [], outputs: [] }
      )),
    };

    const context = {
      channels: new Map([[channel.channelId, channel]]),
      preparedSettle: new Map(),
      pendingSettlements: new Map(),
      operations: operationStore(),
      signer: signing.signer,
      leaseProvider: signing.leaseProvider,
      chainProvider,
      localParticipant: { partyId: 'alice', publicKeyDigest: signing.publicKeyDigest, addressIndex: 0 },
      custodyMode: 'self',
      swarm: { connectToPeer: jest.fn(async () => peer) },
    } as unknown as HostApiContext;
    const methods = createHostMethods(context);

    const settled = await methods.get('omnia/settle')!({
      operationId: 'settle-1',
      channelId: channel.channelId,
      broadcastProofs: { coinProofs: ['0x01'], scriptProofs: ['0x02'] },
    });

    // Broadcast is not a close.
    expect(settled).toMatchObject({
      success: true,
      settlementTxId: 'tx-settle',
      status: 'closing_mutual',
      confirmed: false,
      mutualClose: { status: 'broadcast', settlementTxpowId: 'tx-settle' },
    });
    expect(context.channels.get(channel.channelId)!.status).toBe('closing_mutual');
    expect(context.channels.get(channel.channelId)!.mutualClose).toMatchObject({
      status: 'broadcast',
      settlementTxpowId: 'tx-settle',
    });
    expect(context.pendingSettlements!.size).toBe(1);
    expect(context.pendingSettlements!.get(channel.channelId)).toMatchObject({
      txpowId: 'tx-settle',
      observedInclusion: false,
    });

    // The transaction is included (depth 1) → the next reconciliation closes it.
    tip = 42;
    settledBlock = 41;
    const reconciled = await reconcilePendingCloses(context);
    expect(reconciled.settled).toEqual([channel.channelId]);
    expect(context.channels.get(channel.channelId)!.status).toBe('closed');
    expect(context.channels.get(channel.channelId)!.mutualClose).toMatchObject({
      status: 'confirmed',
      confirmedTxpowId: 'tx-settle',
    });
    expect(context.pendingSettlements!.size).toBe(0);
  });

  it('reopens monitoring when a reorg removes an included settlement', async () => {
    const signing = createHostSigning(loadConfigFromEnv({ OMNIA_HOST_SEED: HEX_SEED, OMNIA_HOST_DB: `${dbPath}.reorg` }));
    const bob = createHostSigning(loadConfigFromEnv({
      OMNIA_HOST_SEED: '0x' + 'cd'.repeat(32),
      OMNIA_HOST_DB: `${dbPath}.reorg.bob`,
      OMNIA_LOCAL_ADDRESS_INDEX: '1',
    }));
    const channel = { ...channelFor(signing, bob), status: 'closing_mutual' as const };
    const context = {
      channels: new Map([[channel.channelId, channel]]),
      pendingSettlements: new Map([[channel.channelId, {
        channelId: channel.channelId,
        txpowId: 'tx-settle',
        fundingCoinId: channel.fundingCoinId,
        outputs: [{ address: '0x' + '44'.repeat(32), amount: 600n }],
        minConfirmations: 1,
        broadcastAt: Date.now(),
        observedInclusion: true,
        observedDepth: 1,
      }]]),
      operations: operationStore(),
      localParticipant: { partyId: 'alice', publicKeyDigest: signing.publicKeyDigest, addressIndex: 0 },
      chainProvider: {
        getTip: async () => ({ block: 50, hash: '0x' + '99'.repeat(32) }),
        // The block that contained the settlement is gone: the tx is unknown.
        getTransaction: async () => null,
        getCoin: async () => null,
      },
    } as unknown as HostApiContext;

    const reconciled = await reconcilePendingCloses(context);
    expect(reconciled.reopened).toEqual([channel.channelId]);
    expect(context.channels.get(channel.channelId)!.status).toBe('active');
    expect(context.pendingSettlements!.size).toBe(0);
  });

  it('keeps an unreachable close pending instead of closing or reopening it', async () => {
    const signing = createHostSigning(loadConfigFromEnv({ OMNIA_HOST_SEED: HEX_SEED, OMNIA_HOST_DB: `${dbPath}.pending` }));
    const bob = createHostSigning(loadConfigFromEnv({
      OMNIA_HOST_SEED: '0x' + 'cd'.repeat(32),
      OMNIA_HOST_DB: `${dbPath}.pending.bob`,
      OMNIA_LOCAL_ADDRESS_INDEX: '1',
    }));
    const channel = { ...channelFor(signing, bob), status: 'closing_mutual' as const };
    const context = {
      channels: new Map([[channel.channelId, channel]]),
      pendingSettlements: new Map([[channel.channelId, {
        channelId: channel.channelId,
        txpowId: 'tx-settle',
        minConfirmations: 1,
        broadcastAt: Date.now(),
        observedInclusion: false,
      }]]),
      operations: operationStore(),
      localParticipant: { partyId: 'alice', publicKeyDigest: signing.publicKeyDigest, addressIndex: 0 },
      chainProvider: {
        getTip: async () => ({ block: 50, hash: '0x' + '99'.repeat(32) }),
        getTransaction: async () => null,
        getCoin: async () => null,
      },
    } as unknown as HostApiContext;

    const reconciled = await reconcilePendingCloses(context);
    expect(reconciled.settled).toEqual([]);
    expect(reconciled.reopened).toEqual([]);
    expect(context.channels.get(channel.channelId)!.status).toBe('closing_mutual');
    expect(context.pendingSettlements!.size).toBe(1);
  });
});

describe('OMN-172 factory close confirmation', () => {
  function factoryContext(status: 'active' | 'closing' | 'closed', chain: Record<string, unknown>) {
    const factory = {
      factoryId: 'factory-1',
      status,
      tokenId: '0x00',
      tokenScale: 0,
      totalValue: 1000n,
      currentSequence: 1,
      fundingCoinId: '0x' + 'cc'.repeat(32),
      fundingTxId: '0x' + 'ef'.repeat(32),
      allocations: { alice: 600n, bob: 400n },
      participants: [
        { partyId: 'alice', publicKeyDigest: '0x' + 'aa'.repeat(32), addressIndex: 0, contributionAmount: 600n, settlementAddress: '0x' + '44'.repeat(32) },
        { partyId: 'bob', publicKeyDigest: '0x' + 'bb'.repeat(32), addressIndex: 1, contributionAmount: 400n, settlementAddress: '0x' + '55'.repeat(32) },
      ],
      virtualChannels: [],
      stateLog: [],
      closingState: null,
      pendingCommitment: null,
      createdAt: 1,
      updatedAt: 1,
    } as unknown as ChannelFactory;
    const context = {
      channels: new Map(),
      factories: new Map([[factory.factoryId, factory]]),
      factoryBundles: { alice: {} },
      pendingFactoryCloses: new Map(),
      operations: operationStore(),
      // A mutation surface is only registered when signing material exists;
      // closeFactory itself is stubbed below.
      signer: { publicKeyDigest: '0x' + 'aa'.repeat(32), sign: jest.fn() },
      leaseProvider: {},
      localParticipant: { partyId: 'alice', publicKeyDigest: '0x' + 'aa'.repeat(32), addressIndex: 0 },
      custodyMode: 'self',
      chainProvider: chain,
    } as unknown as HostApiContext;
    return { context, factory };
  }

  it('does not mark a factory closed on broadcast, and closes it when included', async () => {
    const factoryModule = await import('@totemsdk/omnia-factory');
    const closeSpy = jest.spyOn(factoryModule, 'closeFactory').mockResolvedValue({
      txpowId: 'tx-factory-close',
      finalAllocations: { alice: 600n, bob: 400n },
    } as never);
    let tip = 10;
    let block: number | null = null;
    const { context } = factoryContext('active', {
      getTip: async () => ({ block: tip, hash: '0x' + '99'.repeat(32) }),
      getTransaction: async (txpowid: string) => (block === null ? null : { txpowid, block, inputs: [], outputs: [] }),
      getCoins: async () => [],
    });
    const methods = createHostMethods(context);

    try {
      const closed = await methods.get('omnia/closeFactory')!({ operationId: 'close-1', factoryId: 'factory-1' });
      expect(closed).toMatchObject({
        success: true,
        settlementTxId: 'tx-factory-close',
        status: 'closing',
        confirmed: false,
      });
      expect(context.factories!.get('factory-1')!.status).toBe('closing');
      expect(context.pendingFactoryCloses!.size).toBe(1);

      tip = 20;
      block = 19;
      const reconciled = await reconcilePendingCloses(context);
      expect(reconciled.closedFactories).toEqual(['factory-1']);
      expect(context.factories!.get('factory-1')!.status).toBe('closed');
      expect(context.pendingFactoryCloses!.size).toBe(0);
    } finally {
      closeSpy.mockRestore();
    }
  });

  it('reopens a factory whose close transaction reorged out', async () => {
    const { context } = factoryContext('closing', {
      getTip: async () => ({ block: 30, hash: '0x' + '99'.repeat(32) }),
      getTransaction: async () => null,
      getCoins: async () => [],
    });
    context.pendingFactoryCloses!.set('factory-1', {
      factoryId: 'factory-1',
      txpowId: 'tx-factory-close',
      minConfirmations: 1,
      broadcastAt: Date.now(),
      observedInclusion: true,
      observedDepth: 1,
    });

    const reconciled = await reconcilePendingCloses(context);
    expect(reconciled.reopenedFactories).toEqual(['factory-1']);
    expect(context.factories!.get('factory-1')!.status).toBe('active');
    expect(context.pendingFactoryCloses!.size).toBe(0);
  });

  // ── R2-SET-6 / R2-SIGN-8 ───────────────────────────────────────────────────
  it('requires the wallet broadcast proofs and refuses to close a live or unilateral channel', async () => {
    const signing = createHostSigning(loadConfigFromEnv({
      OMNIA_HOST_SEED: HEX_SEED,
      OMNIA_HOST_DB: `${dbPath}.guards`,
    }));
    const bob = createHostSigning(loadConfigFromEnv({
      OMNIA_HOST_SEED: '0x' + 'cd'.repeat(32),
      OMNIA_HOST_DB: `${dbPath}.guards.bob`,
      OMNIA_LOCAL_ADDRESS_INDEX: '1',
    }));
    const live = channelFor(signing, bob);
    const context = {
      channels: new Map([[live.channelId, live]]),
      preparedSettle: new Map(),
      pendingSettlements: new Map(),
      operations: operationStore(),
      signer: signing.signer,
      leaseProvider: signing.leaseProvider,
      chainProvider: {
        submitTransaction: jest.fn(),
        getTip: async () => ({ block: 10, hash: '0x' + '99'.repeat(32) }),
        getTransaction: async (txpowid: string) => ({ txpowid, block: 9, inputs: [], outputs: [] }),
      },
      localParticipant: { partyId: 'alice', publicKeyDigest: signing.publicKeyDigest, addressIndex: 0 },
      custodyMode: 'self',
    } as unknown as HostApiContext;
    const methods = createHostMethods(context);

    // Without the witness nothing is signed or marked closing.
    await expect(methods.get('omnia/settle')!({
      operationId: 'settle-no-proofs',
      channelId: live.channelId,
    })).rejects.toThrow(/broadcast proofs/);
    expect(context.channels.get(live.channelId)!.status).toBe('active');

    // A live channel is not closed by a status flip.
    await expect(methods.get('omnia/closeChannel')!({
      operationId: 'close-live',
      channelId: live.channelId,
    })).resolves.toMatchObject({ success: false, errorCode: 'CHANNEL_LIVE' });
    expect(context.channels.get(live.channelId)!.status).toBe('active');

    // Nor is a channel with a unilateral close in progress.
    context.channels.set(live.channelId, {
      ...live,
      status: 'closing_unilateral',
      unilateralClose: {
        channelId: live.channelId,
        sequence: 1,
        updateTxHex: '0x00',
        settlementTxHex: '0x00',
        contestStartBlock: 1,
        contestDeadlineBlock: 257,
        status: 'settlement_broadcast',
        settlementTxpowId: 'tx-unilateral',
      },
    });
    await expect(methods.get('omnia/closeChannel')!({
      operationId: 'close-unilateral',
      channelId: live.channelId,
    })).resolves.toMatchObject({ success: false, errorCode: 'UNILATERAL_CLOSE_IN_PROGRESS' });
    expect(context.channels.get(live.channelId)!.status).toBe('closing_unilateral');
  });
});
