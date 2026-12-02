/**
 * R2 audit round 2 — omnia integration concurrency and replay findings.
 *
 * These tests drive the real `integration.ts` routing over an in-memory
 * transport and mock only the channel/sign/settlement primitives, so the
 * critical-section and replay behaviour of the inbound handlers is what is
 * exercised.
 *
 *   R2-CON-6  — settlement co-sign replay is check-then-act
 *   R2-CON-7  — duplicate STATE_UPDATE burns a second pair of leaves
 *   R2-CON-10 — concurrent CHANNEL_PROPOSALs both pass the existing-channel check
 *   R2-SIGN-7 — concurrent STATE_UPDATE handlers verify/sign a stale snapshot
 *   R2-CH-7   — duplicate CHANNEL_PROPOSAL may swap transportPubkey
 */

const mockAcceptChannel = jest.fn();
const mockAttachCounterpartySignature = jest.fn();
const mockVerifyState = jest.fn();
const mockVerifyStateForCoSign = jest.fn();
const mockSignState = jest.fn();
const mockSignSettlementRequest = jest.fn();
const mockProposeSettlement = jest.fn();
const mockBuildSettlementSigningRequest = jest.fn();

jest.mock('../channel', () => ({
  acceptChannel: mockAcceptChannel,
  attachCounterpartySignature: mockAttachCounterpartySignature,
  createChannel: jest.fn(),
  updateState: jest.fn(),
  getChannelReceipt: jest.fn(),
  activateChannel: jest.fn(),
  enforceUpdateGuards: jest.fn(),
  _resetChannelWatermarks: jest.fn(),
}));

jest.mock('../sign', () => ({
  verifyState: mockVerifyState,
  verifyStateForCoSign: mockVerifyStateForCoSign,
  signState: mockSignState,
  signInitialChannelState: jest.fn(),
  signTxDraft: jest.fn(),
  verifyStateSignature: jest.fn(),
  validateStateTransition: jest.fn(),
}));

jest.mock('../settlement', () => ({
  proposeSettlement: mockProposeSettlement,
  signSettlementRequest: mockSignSettlementRequest,
  buildSettlementSigningRequest: mockBuildSettlementSigningRequest,
  buildDisputePayload: jest.fn(),
  markChannelClosing: jest.fn(),
  markChannelClosed: jest.fn(),
}));

import { createInMemoryPair } from '@totemsdk/stream-transport';
import { OmniaPeerImpl } from '../peer';
import { bindPeerIntegration, type ChannelStore } from '../integration';
import type { CasStore } from '@totemsdk/storage';
import type { OmniaMessage } from '../messaging-types';
import type { ChannelProposal, ChannelSigner, OmniaChannel } from '../types';

function waitNextTick(n = 1): Promise<void> {
  return new Promise((resolve) => {
    let count = 0;
    const tick = () => { if (++count >= n) resolve(); else setImmediate(tick); };
    setImmediate(tick);
  });
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const localPkd = '0x' + '11'.repeat(32);
const remotePkd = '0x' + '22'.repeat(32);

const signer: ChannelSigner = {
  publicKeyDigest: localPkd,
  sign: jest.fn(async () => new Uint8Array([1])),
};
const leaseProvider = {
  reserveKeyUse: jest.fn(),
  commitKeyUse: jest.fn(),
  burnReservation: jest.fn(),
};

function channel(overrides: Partial<OmniaChannel> = {}): OmniaChannel {
  return {
    channelId: 'c1',
    fundingTxId: '0xf1',
    fundingCoinId: '0x' + 'cc'.repeat(32),
    fundingScript: 'RETURN TRUE',
    programId: 'eltoo-payment',
    programVersion: 1,
    fundingAddress: '0x' + 'dd'.repeat(32),
    tokenId: '0x00',
    tokenScale: 0,
    totalValue: 1000n,
    parties: [
      { partyId: 'local', publicKeyDigest: localPkd, addressIndex: 0 },
      { partyId: 'remote', publicKeyDigest: remotePkd, addressIndex: 1 },
    ],
    balances: { local: 600n, remote: 400n },
    openingBalances: { local: 600n, remote: 400n },
    pendingHTLCs: [],
    currentSequence: 0,
    latestState: null,
    stateLog: [],
    status: 'active',
    channelType: 'direct',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function proposal(channelId: string, overrides: Partial<ChannelProposal> = {}): ChannelProposal {
  return {
    channelId,
    localParty: {
      partyId: 'remote',
      publicKeyDigest: remotePkd,
      addressIndex: 1,
      transportPubkey: '0xremote-transport',
    },
    remoteParty: {
      partyId: 'local',
      publicKeyDigest: localPkd,
      addressIndex: 0,
      transportPubkey: '0xlocal-transport',
    },
    localAmount: 400n,
    remoteAmount: 600n,
    tokenId: '0x00',
    fundingScript: 'RETURN TRUE',
    programId: 'eltoo-payment',
    programVersion: 1,
    fundingTxId: '0x' + 'ff'.repeat(32),
    fundingCoinId: '0x' + 'cc'.repeat(32),
    ...overrides,
  };
}

function channelFromProposal(value: ChannelProposal): OmniaChannel {
  return channel({
    channelId: value.channelId,
    fundingCoinId: value.fundingCoinId,
    fundingScript: value.fundingScript,
    parties: [value.localParty, value.remoteParty],
    balances: { [value.localParty.partyId]: value.localAmount, [value.remoteParty.partyId]: value.remoteAmount },
    openingBalances: {
      [value.localParty.partyId]: value.localAmount,
      [value.remoteParty.partyId]: value.remoteAmount,
    },
    totalValue: value.localAmount + value.remoteAmount,
  });
}

function harness(config: Parameters<typeof bindPeerIntegration>[2]) {
  const [sideA, sideB] = createInMemoryPair();
  const peerA = new OmniaPeerImpl(sideA, { pubkey: '0xremote-transport' });
  const peerB = new OmniaPeerImpl(sideB, { pubkey: '0xlocal-transport' });
  const store: ChannelStore = new Map();
  const replies: OmniaMessage[] = [];
  peerB.onMessage((msg) => replies.push(msg));
  bindPeerIntegration(peerA, store, config);
  return { peerA, peerB, store, replies, disconnect: () => { peerA.disconnect(); peerB.disconnect(); } };
}

function stateUpdate(sequence: number, balances: Record<string, bigint>) {
  return {
    sequence,
    balances,
    pendingHTLCs: [],
    stateVariables: [],
    transactionHex: '0x00',
    signatures: { remote: new Uint8Array([9]) },
    signingIndices: { remote: { addressIndex: 0, l1: 0, l2: 1 } },
  };
}

function partialState(sequence: number, balances: Record<string, bigint>) {
  return {
    sequence,
    balances,
    pendingHTLCs: [],
    stateVariables: [],
    transactionHex: '0x00',
    signatures: { local: new Uint8Array([7]) },
    signingIndices: { local: { addressIndex: 0, l1: 0, l2: 2 } },
    closePackage: { partial: true },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockVerifyState.mockResolvedValue({ valid: true, errors: [] });
  mockVerifyStateForCoSign.mockResolvedValue({ valid: true, errors: [] });
  mockAttachCounterpartySignature.mockImplementation((channelArg: OmniaChannel, local: { sequence: number; balances: Record<string, bigint> }) => ({
    channel: { ...channelArg, latestState: local, currentSequence: local.sequence, balances: local.balances },
    signedState: local,
  }));
});

describe('R2-CON-10 concurrent CHANNEL_PROPOSALs', () => {
  it('opens the channel once; the second proposal is a duplicate, not an overwrite', async () => {
    const release: Array<() => void> = [];
    mockAcceptChannel.mockImplementation(async (value: ChannelProposal) => {
      await new Promise<void>((resolve) => release.push(resolve));
      return channelFromProposal(value);
    });
    const { peerB, store, replies, disconnect } = harness({ allowUnverifiedChannelProposal: true });

    const first = peerB.sendMessage({ type: 'CHANNEL_PROPOSAL', channelId: 'c1', nonce: 1, payload: proposal('c1') } as never);
    const second = peerB.sendMessage({ type: 'CHANNEL_PROPOSAL', channelId: 'c1', nonce: 2, payload: proposal('c1') } as never);
    await waitNextTick(6);

    // The second delivery must wait behind the first: both used to read an empty
    // store and both call acceptChannel().
    expect(mockAcceptChannel).toHaveBeenCalledTimes(1);

    release.forEach((resolve) => resolve());
    await Promise.all([first, second]);
    await waitNextTick(8);

    expect(mockAcceptChannel).toHaveBeenCalledTimes(1);
    expect(store.size).toBe(1);
    expect(replies.filter((reply) => reply.type === 'ACK')).toHaveLength(2);
    disconnect();
  });
});

describe('R2-CH-7 duplicate proposal party identity', () => {
  it('rejects a replay that swaps the remote transport identity', async () => {
    mockAcceptChannel.mockImplementation(async (value: ChannelProposal) => channelFromProposal(value));
    const { peerB, store, replies, disconnect } = harness({ allowUnverifiedChannelProposal: true });

    await peerB.sendMessage({ type: 'CHANNEL_PROPOSAL', channelId: 'c1', nonce: 1, payload: proposal('c1') } as never);
    await waitNextTick(8);
    expect(store.get('c1')?.parties[0].transportPubkey).toBe('0xremote-transport');

    const swapped = proposal('c1');
    swapped.localParty = { ...swapped.localParty, transportPubkey: '0xattacker-transport' };
    await peerB.sendMessage({ type: 'CHANNEL_PROPOSAL', channelId: 'c1', nonce: 2, payload: swapped } as never);
    await waitNextTick(8);

    const error = replies.find((reply) => reply.type === 'ERROR');
    expect(error).toBeDefined();
    expect(String((error?.payload as { error?: string }).error)).toMatch(/different opening terms/);
    expect(store.get('c1')?.parties[0].transportPubkey).toBe('0xremote-transport');
    // The forged replay must not be acknowledged as an accepted opening.
    expect(replies.filter((reply) => reply.type === 'ACK')).toHaveLength(1);
    disconnect();
  });
});

describe('R2-CON-7 duplicate STATE_UPDATE', () => {
  it('co-signs an identical duplicate once, even when both arrive together', async () => {
    mockSignState.mockImplementation(async (_channel: OmniaChannel, update: { newSequence: number; newBalances: Record<string, bigint> }) => {
      await delay(10);
      return partialState(update.newSequence, update.newBalances);
    });
    const store: ChannelStore = new Map([['c1', channel()]]);
    const [sideA, sideB] = createInMemoryPair();
    const peerA = new OmniaPeerImpl(sideA, { pubkey: '0xremote' });
    const peerB = new OmniaPeerImpl(sideB, { pubkey: '0xlocal' });
    const replies: OmniaMessage[] = [];
    peerB.onMessage((msg) => replies.push(msg));
    bindPeerIntegration(peerA, store, {
      signer,
      leaseProvider: leaseProvider as never,
      coSignPolicy: { authorize: () => ({ allowed: true }) },
    });

    const payload = stateUpdate(1, { local: 500n, remote: 500n });
    const first = peerB.sendMessage({ type: 'STATE_UPDATE', channelId: 'c1', nonce: 1, payload } as never);
    const second = peerB.sendMessage({
      type: 'STATE_UPDATE',
      channelId: 'c1',
      nonce: 2,
      payload: stateUpdate(1, { local: 500n, remote: 500n }),
    } as never);
    await Promise.all([first, second]);
    await waitFor(() => replies.filter((reply) => reply.type === 'ACK').length === 2);

    // One pair of leaves for one commitment (OMN-048/R2-CON-7).
    expect(mockSignState).toHaveBeenCalledTimes(1);
    expect(replies.filter((reply) => reply.type === 'ACK')).toHaveLength(2);
    peerA.disconnect();
    peerB.disconnect();
  });
});

describe('R2-SIGN-7 concurrent STATE_UPDATE snapshots', () => {
  it('verifies each state against the channel left by the previous delivery', async () => {
    const seen: number[] = [];
    mockVerifyStateForCoSign.mockImplementation(async (channelArg: OmniaChannel) => {
      seen.push(channelArg.currentSequence);
      await delay(5);
      return { valid: true, errors: [] };
    });
    mockSignState.mockImplementation(async (channelArg: OmniaChannel, update: { newSequence: number; newBalances: Record<string, bigint> }) => {
      await delay(10);
      return partialState(update.newSequence, update.newBalances);
    });
    const store: ChannelStore = new Map([['c1', channel()]]);
    const [sideA, sideB] = createInMemoryPair();
    const peerA = new OmniaPeerImpl(sideA, { pubkey: '0xremote' });
    const peerB = new OmniaPeerImpl(sideB, { pubkey: '0xlocal' });
    bindPeerIntegration(peerA, store, {
      signer,
      leaseProvider: leaseProvider as never,
      coSignPolicy: { authorize: () => ({ allowed: true }) },
    });

    await Promise.all([
      peerB.sendMessage({
        type: 'STATE_UPDATE', channelId: 'c1', nonce: 1,
        payload: stateUpdate(1, { local: 500n, remote: 500n }),
      } as never),
      peerB.sendMessage({
        type: 'STATE_UPDATE', channelId: 'c1', nonce: 2,
        payload: stateUpdate(1, { local: 400n, remote: 600n }),
      } as never),
    ]);
    await waitFor(() => seen.length === 2);

    // The second delivery must not verify against the pre-serialization snapshot
    // (0, 0): by then the first co-signed state is the channel's current state.
    expect(seen).toEqual([0, 1]);
    peerA.disconnect();
    peerB.disconnect();
  });
});

function memoryCasStore(): CasStore & { values: Map<string, unknown> } {
  const values = new Map<string, unknown>();
  const revisions = new Map<string, number>();
  return {
    values,
    async conditionalUpdate<T>(key: string, update: (current: T | null) => { next: T } | { abort: string }) {
      const current = (values.get(key) as T | undefined) ?? null;
      const decision = update(current);
      if ('abort' in decision) {
        return { applied: false, value: current, revision: revisions.get(key) ?? 0 };
      }
      values.set(key, decision.next);
      const revision = (revisions.get(key) ?? 0) + 1;
      revisions.set(key, revision);
      return { applied: true, value: decision.next, revision };
    },
  };
}

describe('R2-CON-6 settlement co-sign replay', () => {
  it('refuses to co-sign a second, conflicting settlement at one sequence', async () => {
    mockSignSettlementRequest.mockImplementation(async () => {
      await delay(10);
      return {
        partyId: 'local',
        signature: new Uint8Array([1, 2, 3]),
        indices: { addressIndex: 0, l1: 0, l2: 9 },
      };
    });
    const store: ChannelStore = new Map([['c1', channel()]]);
    const [sideA, sideB] = createInMemoryPair();
    const peerA = new OmniaPeerImpl(sideA, { pubkey: '0xremote' });
    const peerB = new OmniaPeerImpl(sideB, { pubkey: '0xlocal' });
    const replies: OmniaMessage[] = [];
    peerB.onMessage((msg) => replies.push(msg));
    bindPeerIntegration(peerA, store, {
      signer,
      leaseProvider: leaseProvider as never,
      settlementCasStore: memoryCasStore(),
      requireDurableSettlementReplay: true,
    });

    const request = (nonce: number, settlementTxHex: string, digestHex: string) => ({
      type: 'SETTLEMENT_PROPOSAL' as const,
      channelId: 'c1',
      nonce,
      payload: { signRequest: true, sequence: 1, settlementTxHex, digestHex },
    });

    await Promise.all([
      peerB.sendMessage(request(1, '0xaaaa', '0x' + 'aa'.repeat(32)) as never),
      peerB.sendMessage(request(2, '0xbbbb', '0x' + 'bb'.repeat(32)) as never),
    ]);
    await waitFor(() => replies.some((reply) => reply.type === 'ERROR'));

    expect(mockSignSettlementRequest).toHaveBeenCalledTimes(1);
    const error = replies.find((reply) => reply.type === 'ERROR');
    expect(error).toBeDefined();
    expect(String((error?.payload as { error?: string }).error)).toMatch(/conflicting settlement/);
    peerA.disconnect();
    peerB.disconnect();
  });

  it('fails closed when a durable guarantee is required but no CAS store is configured', async () => {    const store: ChannelStore = new Map([['c1', channel()]]);
    const [sideA, sideB] = createInMemoryPair();
    const peerA = new OmniaPeerImpl(sideA, { pubkey: '0xremote' });
    const peerB = new OmniaPeerImpl(sideB, { pubkey: '0xlocal' });
    const replies: OmniaMessage[] = [];
    peerB.onMessage((msg) => replies.push(msg));
    bindPeerIntegration(peerA, store, {
      signer,
      leaseProvider: leaseProvider as never,
      requireDurableSettlementReplay: true,
    });

    await peerB.sendMessage({
      type: 'SETTLEMENT_PROPOSAL',
      channelId: 'c1',
      nonce: 1,
      payload: { signRequest: true, sequence: 1, settlementTxHex: '0xaaaa', digestHex: '0x' + 'aa'.repeat(32) },
    } as never);
    await waitNextTick(8);

    expect(mockSignSettlementRequest).not.toHaveBeenCalled();
    const error = replies.find((reply) => reply.type === 'ERROR');
    expect(String((error?.payload as { error?: string }).error)).toMatch(/durable conditional/);
    peerA.disconnect();
    peerB.disconnect();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-SIGN-9 — the retry key must identify the whole signed state
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-SIGN-9 state retry key', () => {
  const htlc = (overrides: Record<string, unknown> = {}) => ({
    htlcId: 'h1',
    amount: 100n,
    hashlock: '0x' + 'ab'.repeat(32),
    timeoutBlock: 500n,
    direction: 'offered' as const,
    status: 'pending' as const,
    htlcAddress: '0x' + 'aa'.repeat(32),
    senderPublicKeyDigest: localPkd,
    recipientPublicKeyDigest: remotePkd,
    ...overrides,
  });

  function updateWith(htlcRecord: ReturnType<typeof htlc>) {
    return {
      sequence: 1,
      balances: { local: 500n, remote: 400n },
      pendingHTLCs: [htlcRecord],
      stateVariables: [],
      transactionHex: '0x00',
      signatures: { remote: new Uint8Array([9]) },
      signingIndices: { remote: { addressIndex: 0, l1: 0, l2: 1 } },
    };
  }

  test('two HTLC states that differ only in direction/address are not one request', async () => {
    mockSignState.mockImplementation(async (
      _channelArg: OmniaChannel,
      update: { newSequence: number; newBalances: Record<string, bigint> },
    ) => partialState(update.newSequence, update.newBalances));
    const store: ChannelStore = new Map([['c1', channel()]]);
    const [sideA, sideB] = createInMemoryPair();
    const peerA = new OmniaPeerImpl(sideA, { pubkey: '0xremote' });
    const peerB = new OmniaPeerImpl(sideB, { pubkey: '0xlocal' });
    const replies: OmniaMessage[] = [];
    peerB.onMessage((msg) => replies.push(msg));
    bindPeerIntegration(peerA, store, {
      signer,
      leaseProvider: leaseProvider as never,
      coSignPolicy: { authorize: () => ({ allowed: true }) },
    });

    await peerB.sendMessage({
      type: 'STATE_UPDATE', channelId: 'c1', nonce: 1, payload: updateWith(htlc()),
    } as never);
    await waitFor(() => replies.filter((reply) => reply.type === 'ACK').length === 1);

    await peerB.sendMessage({
      type: 'STATE_UPDATE',
      channelId: 'c1',
      nonce: 2,
      payload: updateWith(htlc({ direction: 'received', htlcAddress: '0x' + 'bb'.repeat(32) })),
    } as never);
    await waitFor(() => replies.filter((reply) => reply.type === 'ACK').length === 2);

    // A different HTLC (direction + payout address) is a different state: it
    // must be verified and co-signed, not answered from the first reply.
    expect(mockSignState).toHaveBeenCalledTimes(2);
    peerA.disconnect();
    peerB.disconnect();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// R2-SET-8 — the inbound settlement co-sign passes the SignerPort through
// ─────────────────────────────────────────────────────────────────────────────

describe('R2-SET-8 settlement co-sign forwards the custody gate', () => {
  test('signSettlementRequest receives the configured signerPort', async () => {
    mockSignSettlementRequest.mockResolvedValue({
      partyId: 'local',
      signature: new Uint8Array([1]),
      indices: { addressIndex: 0, l1: 0, l2: 9 },
    });
    const store: ChannelStore = new Map([['c1', channel()]]);
    const [sideA, sideB] = createInMemoryPair();
    const peerA = new OmniaPeerImpl(sideA, { pubkey: '0xremote' });
    const peerB = new OmniaPeerImpl(sideB, { pubkey: '0xlocal' });
    bindPeerIntegration(peerA, store, {
      signer,
      leaseProvider: leaseProvider as never,
      signerPort: { publicKeyDigest: localPkd, sign: jest.fn(async () => new Uint8Array([1])) },
    });

    await peerB.sendMessage({
      type: 'SETTLEMENT_PROPOSAL',
      channelId: 'c1',
      nonce: 1,
      payload: { signRequest: true, sequence: 1, settlementTxHex: '0xaaaa', digestHex: '0x' + 'aa'.repeat(32) },
    } as never);
    await waitFor(() => mockSignSettlementRequest.mock.calls.length > 0);

    expect(mockSignSettlementRequest).toHaveBeenCalledTimes(1);
    const args = mockSignSettlementRequest.mock.calls[0] as unknown[];
    expect(args[4]).toBeDefined();
    expect((args[4] as { publicKeyDigest: string }).publicKeyDigest).toBe(localPkd);
    peerA.disconnect();
    peerB.disconnect();
  });
});
