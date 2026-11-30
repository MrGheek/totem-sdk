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
  proposeSettlement: jest.fn(),
  markChannelClosing: jest.fn((c: unknown) => ({ ...(c as object), status: 'closing_mutual' })),
  markChannelClosed: jest.fn((c: unknown) => ({ ...(c as object), status: 'closed' })),
}));

import { attachCounterpartySignature, buildChannelOpening, finalizeChannelOpening, updateState } from '../channel.js';
import { proposeSettlement, markChannelClosed } from '../settlement.js';
import { createRelayOmniaOperations } from '../relay-client.js';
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
const chainProvider = { broadcastTxPoW: jest.fn(), getCoins: jest.fn() } as never;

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

  it('settle proposes a mutual settlement and marks the channel closed', async () => {
    const channels = new Map([['c1', channel()]]);
    proposeSettlementMock.mockResolvedValue({
      settlementPayload: { txpowId: 't1', balances: { p1: 5n, p2: 15n } },
      partialState: {},
    });
    const { operations } = ops(channels);

    const result = (await operations.settle!({ channelId: 'c1' })) as { settlementTxId: string };

    expect(proposeSettlementMock).toHaveBeenCalledTimes(1);
    expect(markChannelClosedMock).toHaveBeenCalled();
    expect(channels.get('c1')?.status).toBe('closed');
    expect(result.settlementTxId).toBe('t1');
  });

  it('refuses to close a live channel and records a closing one (OMN-168)', async () => {
    const live = new Map([['c1', channel()]]);
    const { operations } = ops(live);
    const refused = (await operations.closeChannel!({ channelId: 'c1' })) as {
      success: boolean;
      errorCode: string;
    };
    expect(refused.success).toBe(false);
    expect(refused.errorCode).toBe('CHANNEL_LIVE');
    expect(live.get('c1')?.status).toBe('active');

    const closing = new Map([['c1', channel({ status: 'closing_mutual' })]]);
    const { operations: closingOps } = ops(closing);
    const result = (await closingOps.closeChannel!({ channelId: 'c1' })) as { success: boolean };
    expect(result.success).toBe(true);
    expect(closing.get('c1')?.status).toBe('closed');
  });

  it('throws on an unknown channel', async () => {
    const { operations } = ops();
    await expect(operations.pay!({ channelId: 'missing', amount: '1' })).rejects.toThrow(/not found/);
    await expect(operations.settle!({ channelId: 'missing' })).rejects.toThrow(/not found/);
  });
});
