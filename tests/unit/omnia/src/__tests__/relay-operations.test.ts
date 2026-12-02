/**
 * Local Omnia channel operations ported from omnia-host (RFC-014 §6.3),
 * backed by injected wallet signing material.
 */

jest.mock('../channel.js', () => ({
  buildChannelOpening: jest.fn(),
  finalizeChannelOpening: jest.fn(),
  createChannel: jest.fn(),
  updateState: jest.fn(),
  attachCounterpartySignature: jest.fn(),
  signChannelProposal: jest.fn(async (proposal: unknown) => proposal),
}));
jest.mock('../settlement.js', () => ({
  ...jest.requireActual('../settlement.js'),
  proposeSettlement: jest.fn(),
  markChannelClosing: jest.fn((c: unknown) => ({ ...(c as object), status: 'closing_mutual' })),
  markChannelClosed: jest.fn((c: unknown) => ({ ...(c as object), status: 'closed' })),
}));

import { attachCounterpartySignature, buildChannelOpening, finalizeChannelOpening, updateState } from '../channel.js';
import { proposeSettlement, markChannelClosed } from '../settlement.js';
import { createRelayOmniaOperations } from '../relay-client.js';
import { buildSettlementTx, serializeTxDraft } from '../transactions.js';
import { atomsToAmount } from '@totemsdk/core';
import type { OmniaSwarm, OmniaPeer } from '../messaging-types.js';
import type { OmniaChannel } from '../types.js';

const buildChannelOpeningMock = buildChannelOpening as jest.Mock;
const finalizeChannelOpeningMock = finalizeChannelOpening as jest.Mock;
const updateStateMock = updateState as jest.Mock;
const attachCounterpartySignatureMock = attachCounterpartySignature as jest.Mock;
const proposeSettlementMock = proposeSettlement as jest.Mock;
const markChannelClosedMock = markChannelClosed as jest.Mock;

const localParticipant = { partyId: 'p1', publicKeyDigest: 'aa', addressIndex: 0 };
const signer = { publicKeyDigest: 'aa', sign: jest.fn() };
const leaseProvider = { reserveKeyUse: jest.fn(), releaseReservation: jest.fn() };
const chainProviderMocks = {
  broadcastTxPoW: jest.fn(),
  getCoins: jest.fn(),
  getTransaction: jest.fn(async (): Promise<unknown> => null),
  getTip: jest.fn(async () => ({ block: 100, hash: '0x64' })),
};
const chainProvider = chainProviderMocks as never;

function fakeSwarm(respond?: (message: unknown) => unknown) {
  let handler: ((message: unknown) => void) | undefined;
  const peer = {
    sendMessage: jest.fn(async (message: unknown) => {
      const reply = respond?.(message);
      if (reply) handler?.(reply);
    }),
    onMessage: jest.fn((callback: (message: unknown) => void) => {
      handler = callback;
      return () => { handler = undefined; };
    }),
  } as unknown as OmniaPeer;
  const swarm: OmniaSwarm = {
    advertise: jest.fn(),
    connectToPeer: jest.fn(async () => peer),
    listenForChannels: jest.fn(() => () => {}),
    broadcast: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
  };
  return { swarm, peer };
}

function channel(overrides: Partial<OmniaChannel> = {}): OmniaChannel {
  return {
    channelId: 'c1',
    status: 'active',
    tokenId: '0x00',
    totalValue: 20n,
    currentSequence: 1,
    parties: [
      { partyId: 'p1', publicKeyDigest: 'aa', addressIndex: 0 },
      { partyId: 'p2', publicKeyDigest: 'bb', addressIndex: 0 },
    ],
    balances: { p1: 10n, p2: 10n },
    pendingHTLCs: [],
    ...overrides,
  } as unknown as OmniaChannel;
}

function ops(
  channels = new Map<string, OmniaChannel>(),
  respond?: (message: unknown) => unknown,
) {
  const { swarm, peer } = fakeSwarm(respond);
  const fundingWitnessBuilder = {
    build: jest.fn(async () => ({ fundingWitnessBytes: new Uint8Array([1, 2, 3]) })),
  };
  const operations = createRelayOmniaOperations({
    swarm,
    channels,
    localParticipant,
    signer: signer as never,
    leaseProvider: leaseProvider as never,
    chainProvider,
    fundingWitnessBuilder,
  });
  return { operations, swarm, peer, channels, fundingWitnessBuilder };
}

beforeEach(() => jest.clearAllMocks());

describe('RelayOmniaOperations', () => {
  it('openChannel builds the plan, uses the wallet witness builder and sends a CHANNEL_PROPOSAL', async () => {
    const plan = {
      channel: { channelId: 'c1' },
      proposal: { channelId: 'c1' },
      fundingDigest: new Uint8Array(32),
      inputCoinId: '0xabc',
    };
    buildChannelOpeningMock.mockResolvedValue(plan);
    finalizeChannelOpeningMock.mockResolvedValue({
      channel: { channelId: 'c1', fundingTxId: 'f1' },
      proposal: { channelId: 'c1' },
    });
    const { operations, peer, channels, fundingWitnessBuilder } = ops();

    const result = (await operations.openChannel!({
      remotePartyId: 'p2',
      remotePublicKeyDigest: 'bb',
      localAmount: '10',
      remoteAmount: '10',
      fundingCoinId: '0xabc',
    })) as { success: boolean; channelId: string };

    expect(buildChannelOpeningMock).toHaveBeenCalledTimes(1);
    expect(fundingWitnessBuilder.build).toHaveBeenCalledWith(
      expect.objectContaining({ plan, fundingCoinId: '0xabc' }),
    );
    expect(finalizeChannelOpeningMock).toHaveBeenCalledWith(
      plan,
      { fundingWitnessBytes: expect.any(Uint8Array) },
      chainProvider,
    );
    expect(channels.get('c1')).toBeDefined();
    expect(peer.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'CHANNEL_PROPOSAL', channelId: 'c1' }),
    );
    expect(result).toMatchObject({ success: true, channelId: 'c1' });
  });

  it('pay moves balance, persists the update and sends a STATE_UPDATE', async () => {
    const channels = new Map([['c1', channel()]]);
    updateStateMock.mockResolvedValue({
      channel: channel({ currentSequence: 2, balances: { p1: 5n, p2: 15n } }),
      signedState: { sequence: 2 },
    });
    attachCounterpartySignatureMock.mockReturnValue({
      channel: channel({ currentSequence: 2, balances: { p1: 5n, p2: 15n } }),
    });
    const { operations, peer } = ops(channels, (message) => ({
      type: 'ACK',
      channelId: 'c1',
      nonce: (message as { nonce: number }).nonce,
      payload: {
        partialState: {
          signatures: { p2: new Uint8Array([1]) },
          signingIndices: { p2: { addressIndex: 0, l1: 0, l2: 1 } },
          closePackage: {},
        },
      },
    }));

    const result = (await operations.pay!({ channelId: 'c1', amount: '5' })) as { sequence: number };

    expect(updateStateMock).toHaveBeenCalledTimes(1);
    expect(peer.sendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'STATE_UPDATE', channelId: 'c1' }),
    );
    expect(result.sequence).toBe(2);
  });

  it('pay rejects an amount above the local balance', async () => {
    const { operations } = ops(new Map([['c1', channel()]]));
    await expect(operations.pay!({ channelId: 'c1', amount: '999' })).rejects.toThrow(/Insufficient/);
    expect(updateStateMock).not.toHaveBeenCalled();
  });

  it('settle broadcasts, records a pending settlement and never marks the channel closed (R2-SET-6)', async () => {
    const channels = new Map<string, OmniaChannel>([['c1', channel()]]);
    const settlementDraft = buildSettlementTx(
      channel({ fundingAddress: '0x' + '11'.repeat(32), fundingScript: 'RETURN TRUE' }),
      {
        sequence: 1,
        balances: { p1: 5n, p2: 15n },
        pendingHTLCs: [],
        stateVariables: [],
        transactionHex: '',
        signatures: {},
        signingIndices: {},
      },
      { p1: '0x' + 'a1'.repeat(32), p2: '0x' + 'b2'.repeat(32) },
    );
    proposeSettlementMock.mockResolvedValue({
      settlementPayload: {
        txpowId: 't1',
        sequence: 1,
        balances: { p1: 5n, p2: 15n },
        settlementTxHex: serializeTxDraft(settlementDraft),
      },
      partialState: {},
    });
    const { operations } = ops(channels);

    const result = (await operations.settle!({
      channelId: 'c1',
      broadcastProofs: { coinProofs: [new Uint8Array([1])], scriptProofs: [new Uint8Array([2])] },
    })) as { settlementTxId: string; confirmed: boolean; status: string };

    expect(proposeSettlementMock).toHaveBeenCalledTimes(1);
    // R2-SET-6: a broadcast is not a closure (OMN-172 was only fixed in the host).
    expect(markChannelClosedMock).not.toHaveBeenCalled();
    expect(channels.get('c1')?.status).toBe('closing_mutual');
    expect(channels.get('c1')?.mutualClose?.settlementTxpowId).toBe('t1');
    expect(result.settlementTxId).toBe('t1');
    expect(result.confirmed).toBe(false);
  });

  it('settle passes canonical settlement addresses, never the raw publicKeyDigest (R2-SET-5)', async () => {
    const channels = new Map<string, OmniaChannel>([['c1', channel()]]);
    proposeSettlementMock.mockResolvedValue({
      settlementPayload: {
        txpowId: 't1',
        sequence: 1,
        balances: { p1: 5n, p2: 15n },
        settlementTxHex: '0x00',
      },
      partialState: {},
    });
    const { operations } = ops(channels);

    await operations.settle!({
      channelId: 'c1',
      broadcastProofs: { coinProofs: [new Uint8Array([1])], scriptProofs: [new Uint8Array([2])] },
    });

    const opts = proposeSettlementMock.mock.calls[0][2] as { partyAddresses: Record<string, string> };
    expect(opts.partyAddresses.p1).not.toBe('aa');
    expect(opts.partyAddresses.p2).not.toBe('bb');
    // The canonical helper derives a spendable WOTS address from the digest.
    expect(opts.partyAddresses.p1).toMatch(/^Mx|^0x/);
  });

  it('settle fails closed without wallet broadcast proofs and leaves the channel untouched', async () => {
    const channels = new Map<string, OmniaChannel>([['c1', channel()]]);
    const { operations } = ops(channels);

    const result = (await operations.settle!({ channelId: 'c1' })) as {
      success: boolean;
      errorCode: string;
    };

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('BROADCAST_PROOFS_REQUIRED');
    expect(proposeSettlementMock).not.toHaveBeenCalled();
    expect(channels.get('c1')?.status).toBe('active');
  });

  it('refuses to close a live channel and keeps a closing one closing (OMN-168 / R2-SIGN-8)', async () => {
    const live = new Map([['c1', channel()]]);
    const { operations } = ops(live);
    const refused = (await operations.closeChannel!({ channelId: 'c1' })) as {
      success: boolean;
      errorCode: string;
    };
    expect(refused.success).toBe(false);
    expect(refused.errorCode).toBe('CHANNEL_LIVE');
    expect(live.get('c1')?.status).toBe('active');

    // R2-SIGN-8: a unilateral close belongs to its own state machine; locally
    // marking it closed strands the in-flight close and its funds.
    const unilateral = new Map<string, OmniaChannel>([['c1', channel({ status: 'closing_unilateral' })]]);
    const { operations: unilateralOps } = ops(unilateral);
    const stranded = (await unilateralOps.closeChannel!({ channelId: 'c1' })) as {
      success: boolean;
      errorCode: string;
    };
    expect(stranded.success).toBe(false);
    expect(stranded.errorCode).toBe('UNILATERAL_CLOSE_IN_PROGRESS');
    expect(unilateral.get('c1')?.status).toBe('closing_unilateral');
  });

  it('closes a cooperative channel only once the signed settlement is confirmed (R2-SET-6)', async () => {
    const settlementDraft = buildSettlementTx(
      channel({ fundingAddress: '0x' + '11'.repeat(32), fundingScript: 'RETURN TRUE' }),
      {
        sequence: 1,
        balances: { p1: 5n, p2: 15n },
        pendingHTLCs: [],
        stateVariables: [],
        transactionHex: '',
        signatures: {},
        signingIndices: {},
      },
      { p1: '0x' + 'a1'.repeat(32), p2: '0x' + 'b2'.repeat(32) },
    );
    const settlementHex = serializeTxDraft(settlementDraft);
    const closing = channel({
      status: 'closing_mutual',
      mutualClose: {
        channelId: 'c1',
        sequence: 1,
        settlementTxHex: settlementHex,
        settlementTxpowId: 't1',
        status: 'broadcast',
      },
    });
    const channels = new Map<string, OmniaChannel>([['c1', closing]]);
    const { operations } = ops(channels);

    // Not visible yet: the channel stays closing.
    chainProviderMocks.getTransaction.mockResolvedValueOnce(null);
    const unseen = (await operations.closeChannel!({ channelId: 'c1' })) as {
      success: boolean;
      errorCode: string;
    };
    expect(unseen.success).toBe(false);
    expect(unseen.errorCode).toBe('SETTLEMENT_UNCONFIRMED');
    expect(channels.get('c1')?.status).toBe('closing_mutual');

    // A confirmed transaction that pays the wrong outputs is not the settlement.
    chainProviderMocks.getTransaction.mockResolvedValueOnce({
      txpowid: 't1',
      block: 95,
      inputs: [{ coinId: '0x' + '11'.repeat(32) }],
      outputs: [{ address: '0x' + 'ff'.repeat(32), amount: atomsToAmount(20n), tokenId: '0x00' }],
    });
    const wrongOutputs = (await operations.closeChannel!({ channelId: 'c1' })) as {
      success: boolean;
      errorCode: string;
    };
    expect(wrongOutputs.success).toBe(false);
    expect(wrongOutputs.errorCode).toBe('SETTLEMENT_UNCONFIRMED');

    // The signed outputs, confirmed: now the channel closes.
    chainProviderMocks.getTransaction.mockResolvedValueOnce({
      txpowid: 't1',
      block: 95,
      inputs: [{ coinId: '0x' + '11'.repeat(32) }],
      outputs: settlementDraft.outputs.map((output) => ({
        address: output.address,
        amount: atomsToAmount(output.amount),
        tokenId: output.tokenId,
      })),
    });
    chainProviderMocks.getTip.mockResolvedValueOnce({ block: 96, hash: '0x60' });
    const closed = (await operations.closeChannel!({ channelId: 'c1' })) as {
      success: boolean;
      status: string;
    };
    expect(closed.success).toBe(true);
    expect(channels.get('c1')?.status).toBe('closed');
    expect(channels.get('c1')?.mutualClose?.status).toBe('confirmed');
  });

  it('throws on an unknown channel', async () => {
    const { operations } = ops();
    await expect(operations.pay!({ channelId: 'missing', amount: '1' })).rejects.toThrow(/not found/);
    await expect(operations.settle!({ channelId: 'missing' })).rejects.toThrow(/not found/);
  });
});
