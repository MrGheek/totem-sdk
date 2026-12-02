import { amountToAtoms } from '@totemsdk/core';
import { _resetChannelWatermarks } from '@totemsdk/omnia';
import { createHostMethods, requestPeerReply, reconcileOperation } from '../api/methods.js';
import { InProcessRoutingProvider } from '../router/routing-provider.js';

/** Channel/pool internals are integer atoms; RPC amounts are decimal MINIMA text. */
const atoms = (value: string | number) => amountToAtoms(String(value));

function channel(overrides: Record<string, unknown> = {}) {
  return {
    channelId: 'channel-1',
    fundingTxId: '0x' + '11'.repeat(32),
    fundingCoinId: '0x' + '22'.repeat(32),
    fundingScript: 'RETURN TRUE',
    programId: 'eltoo-payment',
    programVersion: 1,
    fundingAddress: '0x' + '33'.repeat(32),
    tokenId: '0x00',
    tokenScale: 0,
    totalValue: atoms('10'),
    parties: [
      { partyId: 'alice', publicKeyDigest: '0x' + 'aa'.repeat(32), addressIndex: 0, settlementAddress: '0x' + '44'.repeat(32) },
      { partyId: 'bob', publicKeyDigest: '0x' + 'bb'.repeat(32), addressIndex: 1, settlementAddress: '0x' + '55'.repeat(32) },
    ],
    balances: { alice: atoms('7'), bob: atoms('3') },
    pendingHTLCs: [],
    currentSequence: 0,
    latestState: null,
    stateLog: [],
    status: 'active',
    channelType: 'direct',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as any;
}

function operationStore() {
  const records = new Map<string, any>();
  return {
    get: (id: string) => records.get(id),
    create: (id: string, request?: unknown) => {
      const record = { operationId: id, status: 'pending', request };
      records.set(id, record);
      return record;
    },
    transition: (id: string, _from: string, to: string, patch?: any) => {
      const record = records.get(id);
      record.status = to;
      record.result = patch?.result;
      record.error = patch?.error;
      return record;
    },
    listByStatus: () => [],
  };
}

function mutationContext(channels: Map<string, any>, operations = operationStore()) {
  const signer = {
    publicKeyDigest: '0x' + 'aa'.repeat(32),
    sign: jest.fn(async () => new Uint8Array(1088)),
  };
  let leaf = 0;
  const leaseProvider = {
    reserveKeyUse: jest.fn(async () => { leaf += 1; return { reservationId: `lease-${leaf}`, indices: { addressIndex: 0, l1: 0, l2: leaf }, expiresAt: Date.now() + 1000 }; }),
    commitKeyUse: jest.fn(async () => undefined),
    burnReservation: jest.fn(async () => undefined),
  } as any;
  return {
    context: {
      channels,
      operations: operations as any,
      routing: new InProcessRoutingProvider(),
      signer,
      leaseProvider,
      localParticipant: channels.get('channel-1')!.parties[0],
      chainProvider: { broadcastTxPoW: jest.fn() } as any,
    },
    signer,
    leaseProvider,
  };
}

describe('omnia-host mutations', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
  });

  it('does not register mutation methods without signer capabilities', async () => {
    const methods = createHostMethods({
      channels: new Map([['channel-1', channel()]]),
      routing: new InProcessRoutingProvider(),
    });
    expect(methods.has('totem_omniaPay')).toBe(false);
    expect(methods.has('totem_omniaOpenChannel')).toBe(false);
    expect(methods.has('totem_omniaGetChannels')).toBe(true);
  });

  it('requires a funding source or selectable chain reads when fundingCoinId is omitted', async () => {
    const channels = new Map([['channel-1', channel()]]);
    const { context } = mutationContext(channels, operationStore());
    const methods = createHostMethods(context);

    await expect(
      methods.get('totem_omniaOpenChannel')!({
        operationId: 'open-no-coin',
        remotePartyId: 'bob',
        remotePublicKeyDigest: '0x' + 'bb'.repeat(32),
        localAmount: '6',
        remoteAmount: '4',
      }),
    ).rejects.toThrow(/getAddressInfo \+ exportCoin/);
  });


  it('OMN-024: does not commit a payment the counterparty did not co-sign', async () => {
    const channels = new Map([['channel-1', channel()]]);
    const { context } = mutationContext(channels, operationStore());
    (context as any).swarm = {
      connectToPeer: jest.fn(async () => ({
        sendMessage: jest.fn(async () => undefined),
        onMessage: (cb: (msg: any) => void) => {
          setTimeout(() => cb({ type: 'ACK', channelId: 'channel-1' }), 0);
          return () => undefined;
        },
        onReconnected: () => () => undefined,
      })),
    };
    const methods = createHostMethods(context);
    const before = channels.get('channel-1')!.balances;
    const paid = await methods.get('totem_omniaPay')!({
      operationId: 'pay-no-cosign',
      channelId: 'channel-1',
      amount: '0.5',
    });
    expect(paid).toMatchObject({
      success: false,
      acknowledged: true,
      committed: false,
      errorCode: 'PEER_COSIGNATURE_MISSING',
    });
    expect(channels.get('channel-1')!.balances).toEqual(before);

  });

  it('OMN-024: requestPeerReply resolves null when the peer never answers', async () => {
    const peer = {
      sendMessage: jest.fn(async () => undefined),
      onMessage: () => () => undefined,
      onReconnected: () => () => undefined,
    };
    const reply = await requestPeerReply(
      peer as never,
      { type: 'STATE_UPDATE', channelId: 'channel-1', nonce: 1, payload: {} },
      'channel-1',
      20,
    );
    expect(reply).toBeNull();
  });

  it('updates a channel and replays committed operations', async () => {
    const channels = new Map([['channel-1', channel()]]);
    const operations = operationStore();
    const { context, signer } = mutationContext(channels, operations);
    const methods = createHostMethods(context);

    const params = { operationId: 'op-1', channelId: 'channel-1', amount: '1' };
    const first = await methods.get('totem_omniaPay')!(params);
    const second = await methods.get('totem_omniaPay')!(params);
    expect(first).toMatchObject({ success: true, sequence: 1 });
    expect(second).toEqual(first);
    expect(signer.sign).toHaveBeenCalledTimes(2);
    expect(channels.get('channel-1')!.balances).toEqual({ alice: atoms('6'), bob: atoms('4') });
  });

  it('applies a generic program transition and persists the updated channel', async () => {
    const channels = new Map([['channel-1', channel({ programId: 'counter', programVersion: 1 })]]);
    const { context, signer } = mutationContext(channels);
    const methods = createHostMethods(context);

    const result = await methods.get('totem_omniaApplyProgramTransition')!({
      operationId: 'op-transition',
      channelId: 'channel-1',
      action: 'increment',
      inputs: { by: '3' },
    });

    expect(result).toMatchObject({ success: true, channelId: 'channel-1', sequence: 1, balances: { alice: '7', bob: '3' } });
    expect(channels.get('channel-1')!.latestState).toBeNull();
    expect(channels.get('channel-1')!.pendingProposal).toEqual(expect.objectContaining({ sequence: 1 }));
    expect(signer.sign).toHaveBeenCalledTimes(2);
  });

  it('exposes counter helper methods', async () => {
    const channels = new Map([['channel-1', channel({ programId: 'counter', programVersion: 1 })]]);
    const { context } = mutationContext(channels);
    const methods = createHostMethods(context);

    const result = await methods.get('totem_omniaIncrementCounter')!({
      operationId: 'op-counter',
      channelId: 'channel-1',
      by: '5',
    });

    expect(result).toMatchObject({ success: true, channelId: 'channel-1', sequence: 1 });
    expect(channels.get('channel-1')!.currentSequence).toBe(1);
    expect(channels.get('channel-1')!.balances).toEqual({ alice: atoms('7'), bob: atoms('3') });
  });

  it('records meter readings and transfers payer balance to payee', async () => {
    // R2-SIGN-5: the meter must charge the price agreed in state (STATE(132)),
    // not a caller-supplied one, so the fixture carries that price.
    const channels = new Map([['channel-1', channel({
      programId: 'meter',
      programVersion: 1,
      latestState: {
        sequence: 0,
        balances: { alice: atoms('7'), bob: atoms('3') },
        pendingHTLCs: [],
        stateVariables: [{ port: 132, value: atoms('1'), type: 'number' }],
        transactionHex: '',
        signatures: {},
        signingIndices: {},
      },
    })]]);
    const { context } = mutationContext(channels);
    const methods = createHostMethods(context);

    const result = await methods.get('totem_omniaRecordMeterReading')!({
      operationId: 'op-meter',
      channelId: 'channel-1',
      reading: '2',
      unitPrice: '1',
    });

    expect(result).toMatchObject({ success: true, channelId: 'channel-1', sequence: 1, balances: { alice: '5', bob: '5' } });
    expect(channels.get('channel-1')!.balances).toEqual({ alice: atoms('5'), bob: atoms('5') });
  });

  it('returns the stored result for an identical committed operation', async () => {
    const records = new Map<string, any>();
    records.set('same', { operationId: 'same', status: 'committed', result: { success: true, sequence: 1 } });
    const operations = {
      get: (id: string) => records.get(id),
      create: jest.fn(),
      transition: jest.fn(),
      listByStatus: () => [],
      verifyRequest: () => true,
    };
    const { context } = mutationContext(new Map([['channel-1', channel()]]), operations);
    const methods = createHostMethods(context);
    await expect(methods.get('totem_omniaIncrementCounter')!({
      operationId: 'same', channelId: 'channel-1', by: '1',
    })).resolves.toMatchObject({ success: true, sequence: 1 });
    expect(operations.transition).not.toHaveBeenCalled();
  });

  it('rejects a reused operation ID with different request data', async () => {
    const records = new Map<string, any>();
    records.set('same', { operationId: 'same', status: 'committed', result: { success: true } });
    const operations = {
      get: (id: string) => records.get(id),
      create: (id: string, request: unknown) => {
        const record = { operationId: id, status: 'committed', request, result: { success: true } };
        records.set(id, record);
        return record;
      },
      transition: jest.fn(),
      listByStatus: () => [],
      verifyRequest: () => false,
    };
    const { context } = mutationContext(new Map([['channel-1', channel()]]), operations);
    const methods = createHostMethods(context);
    await expect(methods.get('totem_omniaCloseChannel')!({ operationId: 'same', channelId: 'other' }))
      .rejects.toThrow('does not match the original request');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// OMN-078 — observability failures must not drive the financial lifecycle
// ─────────────────────────────────────────────────────────────────────────────

describe('operation observability failures (OMN-078)', () => {
  it('does not turn a committed operation into a failure when the observer rejects', async () => {
    const operations = operationStore();
    const { context } = mutationContext(new Map([['channel-1', channel()]]), operations);
    (context as any).observe = {
      emit: jest.fn(async () => { throw new Error('observer down'); }),
    };
    const methods = createHostMethods(context);

    const result = await methods.get('totem_omniaIncrementCounter')!({
      operationId: 'observe-committed', channelId: 'channel-1', by: '1',
    });

    expect(result).toMatchObject({ success: true });
    expect(operations.get('observe-committed')!.status).toBe('committed');
  });

  it('does not strand an operation when the executing emit rejects', async () => {
    const operations = operationStore();
    const { context } = mutationContext(new Map([['channel-1', channel()]]), operations);
    (context as any).observe = {
      emit: jest.fn(async (event: { kind?: string }) => {
        if (event.kind === 'operation.executing') throw new Error('observer down');
      }),
    };
    const methods = createHostMethods(context);

    const result = await methods.get('totem_omniaIncrementCounter')!({
      operationId: 'observe-executing', channelId: 'channel-1', by: '1',
    });

    expect(result).toMatchObject({ success: true });
    expect(operations.get('observe-executing')!.status).toBe('committed');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// OMN-079 — an ambiguous side effect is not a retryable failure
// ─────────────────────────────────────────────────────────────────────────────

describe('unknown operation outcomes (OMN-079)', () => {
  beforeEach(() => { _resetChannelWatermarks(); });

  function withBrokenPeer() {
    const operations = operationStore();
    const { context } = mutationContext(new Map([['channel-1', channel()]]), operations);
    // The state is signed and stored before the peer send is attempted.
    (context as any).swarm = {
      connectToPeer: jest.fn(async () => { throw new Error('peer offline'); }),
    };
    const methods = createHostMethods(context);
    return { operations, methods, context };
  }

  it('records an unknown outcome when the peer delivery fails after signing', async () => {
    const { operations, methods } = withBrokenPeer();

    await expect(methods.get('totem_omniaIncrementCounter')!({
      operationId: 'ambiguous-1', channelId: 'channel-1', by: '1',
    })).rejects.toThrow(/could not be delivered/);

    expect(operations.get('ambiguous-1')!.status).toBe('unknown');
  });

  it('refuses to replay an unknown operation', async () => {
    const { methods } = withBrokenPeer();
    await expect(methods.get('totem_omniaIncrementCounter')!({
      operationId: 'ambiguous-2', channelId: 'channel-1', by: '1',
    })).rejects.toThrow();

    await expect(methods.get('totem_omniaIncrementCounter')!({
      operationId: 'ambiguous-2', channelId: 'channel-1', by: '1',
    })).rejects.toThrow(/unknown outcome; reconcile it/);
  });

  it('reconciliation to committed unblocks replay with the recovered result', async () => {
    const { operations, methods, context } = withBrokenPeer();
    await expect(methods.get('totem_omniaIncrementCounter')!({
      operationId: 'ambiguous-3', channelId: 'channel-1', by: '1',
    })).rejects.toThrow();

    reconcileOperation(context, 'ambiguous-3', {
      status: 'committed',
      result: { success: true, channelId: 'channel-1', sequence: 1 },
    });

    const replay = await methods.get('totem_omniaIncrementCounter')!({
      operationId: 'ambiguous-3', channelId: 'channel-1', by: '1',
    });
    expect(replay).toMatchObject({ sequence: 1 });
    expect(operations.get('ambiguous-3')!.status).toBe('committed');
  });

  it('reconciliation to failed makes the operation retryable again', async () => {
    const { operations, methods, context } = withBrokenPeer();
    await expect(methods.get('totem_omniaIncrementCounter')!({
      operationId: 'ambiguous-4', channelId: 'channel-1', by: '1',
    })).rejects.toThrow();

    reconcileOperation(context, 'ambiguous-4', { status: 'failed', error: 'peer never received it' });
    expect(operations.get('ambiguous-4')!.status).toBe('failed');

    // Retrying is allowed again (it fails at the same ambiguous point, which is
    // fine: the point is that it is no longer blocked as unknown).
    await expect(methods.get('totem_omniaIncrementCounter')!({
      operationId: 'ambiguous-4', channelId: 'channel-1', by: '1',
    })).rejects.toThrow(/could not be delivered/);
  });

  it('reconciliation refuses an operation that is not unknown', async () => {
    const operations = operationStore();
    const { context } = mutationContext(new Map([['channel-1', channel()]]), operations);
    const methods = createHostMethods(context);
    await methods.get('totem_omniaIncrementCounter')!({
      operationId: 'settled-1', channelId: 'channel-1', by: '1',
    });

    expect(() => reconcileOperation(context, 'settled-1', { status: 'failed', error: 'x' }))
      .toThrow(/not 'unknown'/);
  });

  it('a failure before any side effect stays plainly retryable', async () => {
    const operations = operationStore();
    const { context } = mutationContext(new Map([['channel-1', channel()]]), operations);
    const methods = createHostMethods(context);

    await expect(methods.get('totem_omniaIncrementCounter')!({
      operationId: 'early-1', channelId: 'missing-channel', by: '1',
    })).rejects.toThrow(/not found/);

    expect(operations.get('early-1')!.status).toBe('failed');
  });
});

describe('exit path 3/5: totem_omniaAdvanceClose', () => {
  const UPDATE_COIN = '0x' + 'cc'.repeat(32);
  const COMMITMENT = '0x' + 'dd'.repeat(32);

  function closingContext() {
    const channels = new Map<string, any>([['channel-1', channel({
      status: 'closing_unilateral',
      latestState: { sequence: 3, stateVariables: [{ port: 102, value: COMMITMENT }] },
      unilateralClose: {
        channelId: 'channel-1',
        sequence: 3,
        updateTxHex: '0xupdate',
        settlementTxHex: '0xsettle',
        contestStartBlock: 100,
        contestDeadlineBlock: 400,
        status: 'update_broadcast',
        updateTxpowId: '0xtx',
      },
    })]]);
    const chainProvider = {
      getTip: jest.fn(async () => ({ block: 101, hash: '0x65' })),
      getTransaction: jest.fn(async (txpowid: string) => ({
        txpowid,
        inputs: [{ coinId: '0x01' }],
        outputs: [{
          coinId: UPDATE_COIN,
          address: '0x' + '33'.repeat(32),
          amount: '10',
          tokenId: '0x00',
        }],
      })),
      getCoin: jest.fn(async (id: string) => (id.toLowerCase() === UPDATE_COIN.toLowerCase()
        ? {
            coinid: id,
            address: '0x' + '33'.repeat(32),
            amount: '10',
            tokenid: '0x00',
            spent: false,
            created: '100',
            state: [{ port: 101, value: '3' }, { port: 102, value: COMMITMENT }],
          }
        : {
            coinid: id,
            address: '0x' + '33'.repeat(32),
            amount: '10',
            tokenid: '0x00',
            spent: true,
            created: '99',
            state: [],
          })),
      exportCoin: jest.fn(async () => ({ coinid: UPDATE_COIN, data: '0x00' })),
      broadcastTxPoW: jest.fn(async () => ({ txpowid: '0xtx' })),
    } as any;

    const context = {
      channels,
      operations: operationStore() as any,
      routing: new InProcessRoutingProvider(),
      signer: { publicKeyDigest: '0x' + 'aa'.repeat(32), sign: async () => new Uint8Array(1088) },
      leaseProvider: {} as any,
      localParticipant: channels.get('channel-1')!.parties[0],
      chainProvider,
    };
    return { context, channels, chainProvider };
  }

  it('records the update coin and persists the advanced channel', async () => {
    const { context, channels } = closingContext();
    const methods = createHostMethods(context);
    const result = await methods.get('totem_omniaAdvanceClose')!({
      operationId: 'advance-1',
      channelId: 'channel-1',
    }) as any;

    expect(result.step).toBe('record');
    expect(result.closeStatus).toBe('update_broadcast');
    expect(channels.get('channel-1')!.unilateralClose.updateCoinId).toBe(UPDATE_COIN);
  });

  it('is not registered without mutation capabilities', () => {
    const methods = createHostMethods({
      channels: new Map(),
      routing: new InProcessRoutingProvider(),
    });
    expect(methods.has('totem_omniaAdvanceClose')).toBe(false);
  });
});
