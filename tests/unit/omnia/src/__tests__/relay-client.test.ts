/**
 * Browser-safe Omnia relay client (RFC-014 §6.3).
 */

import {
  AXIA_RELAY_URL,
  relaySwarmUrl,
  createRelayOmniaClient,
} from '../relay-client.js';
import { updateState } from '../channel.js';
import { _resetChannelWatermarks, setSigningJournal } from '../guards.js';
import type { OmniaSwarm, OmniaPeer } from '../messaging-types.js';
import type { WotsLeaseProvider } from '@totemsdk/wots-lease';
import type { ChannelParticipant, ChannelSigner, OmniaChannel } from '../types.js';

function fakeSwarm(): OmniaSwarm {
  return {
    advertise: jest.fn(),
    connectToPeer: jest.fn(async () => ({}) as OmniaPeer),
    listenForChannels: jest.fn(() => () => {}),
    broadcast: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
  };
}

describe('relay swarm URL', () => {
  it('defaults to the Axia relay', () => {
    expect(relaySwarmUrl()).toBe(AXIA_RELAY_URL);
  });

  it('supports a self-hosted sidecar', () => {
    expect(relaySwarmUrl({ relayUrl: 'wss://relay.internal/ws' })).toBe('wss://relay.internal/ws');
  });

  it('appends an Axia api key to the default endpoint', () => {
    const url = new URL(relaySwarmUrl({ apiKey: 'axia_test' }));
    expect(url.origin + url.pathname).toBe(AXIA_RELAY_URL);
    expect(url.searchParams.get('apiKey')).toBe('axia_test');
  });
});

describe('createRelayOmniaClient', () => {
  it('reports an empty channel registry', async () => {
    const client = createRelayOmniaClient({ swarm: fakeSwarm() });
    const result = (await client.getChannels()) as { success: boolean; channels: unknown[] };
    expect(result.success).toBe(true);
    expect(result.channels).toEqual([]);
    await client.close();
  });

  it('delegates local operations to the injected signing material', async () => {
    const seen: string[] = [];
    const client = createRelayOmniaClient({
      swarm: fakeSwarm(),
      operations: {
        openChannel: async () => { seen.push('open'); return { success: true, channelId: 'c1' }; },
        pay: async () => { seen.push('pay'); return { success: true }; },
      },
    });
    await client.openChannel({ remotePartyId: 'p2' });
    await client.pay({ channelId: 'c1', amount: '5' });
    expect(seen).toEqual(['open', 'pay']);
    await client.close();
  });

  it('returns an explicit UNSUPPORTED when signing material is not configured', async () => {
    const client = createRelayOmniaClient({ swarm: fakeSwarm() });
    const result = (await client.openChannel({})) as { success: boolean; errorCode: string };
    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('UNSUPPORTED');
    await client.close();
  });

  it('marks advanced topology ops unsupported with a reason', async () => {
    const client = createRelayOmniaClient({ swarm: fakeSwarm() });
    for (const name of ['getRoute', 'getSwapRate', 'createFactory', 'spliceIn'] as const) {
      const result = (await client[name]({})) as { success: boolean; errorCode: string; error: string };
      expect(result.success).toBe(false);
      expect(result.errorCode).toBe('UNSUPPORTED');
      expect(result.error).toContain(name);
    }
    await client.close();
  });

  it('reports support truthfully via supports() (RFC-014 Amendment A)', async () => {
    const client = createRelayOmniaClient({ swarm: fakeSwarm() });
    // Advanced ops: unsupported regardless of signing material.
    for (const name of ['createFactory', 'spliceIn', 'getRoute', 'getSwapRate']) {
      const v = client.supports(name);
      expect(typeof v === 'boolean' ? v : v.supported).toBe(false);
    }
    // payMultiHop is not implemented by the base client at all — it must still
    // be reported unsupported (never silently absent/true).
    expect((client.supports('payMultiHop') as { supported: boolean }).supported).toBe(false);
    // Mutations without signing material: unsupported.
    expect((client.supports('openChannel') as { supported: boolean }).supported).toBe(false);
    // Read-only channels query is always supported.
    expect(client.supports('getChannels')).toBe(true);
    // Accepts the connect name namespace too.
    expect((client.supports('totem_omniaSpliceOut') as { supported: boolean }).supported).toBe(false);
    expect(client.supports('totem_omniaGetChannels')).toBe(true);
    await client.close();
  });

  it('affirms mutations once signing material is configured', async () => {
    const client = createRelayOmniaClient({
      swarm: fakeSwarm(),
      localParticipant: { partyId: 'p1', publicKeyDigest: 'aa', addressIndex: 0 },
      signer: { publicKeyDigest: 'aa', sign: async () => ({}) } as never,
      leaseProvider: { reserveKeyUse: async () => ({}), releaseReservation: async () => ({}) } as never,
      chainProvider: {} as never,
    });
    expect(client.supports('openChannel')).toBe(true);
    // Advanced ops stay unsupported even with signing material.
    expect((client.supports('createFactory') as { supported: boolean }).supported).toBe(false);
    await client.close();
  });

  it('wires inbound integration and tears down the swarm on close', async () => {
    const swarm = fakeSwarm();
    const client = createRelayOmniaClient({ swarm });
    expect(swarm.listenForChannels).toHaveBeenCalled();
    await client.close();
    expect(swarm.close).toHaveBeenCalled();
  });

  it('auto-builds local operations when wallet signing material is provided', async () => {
    const client = createRelayOmniaClient({
      swarm: fakeSwarm(),
      localParticipant: { partyId: 'p1', publicKeyDigest: 'aa', addressIndex: 0 },
      signer: { publicKeyDigest: 'aa', sign: async () => ({}) } as never,
      leaseProvider: { reserveKeyUse: async () => ({}), releaseReservation: async () => ({}) } as never,
      chainProvider: {} as never,
    });
    // Not UNSUPPORTED: the operation is wired and validates its parameters.
    await expect(client.openChannel({})).rejects.toThrow(/remotePartyId/);
    await client.close();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// CONC-10 / R2-SIGN-2 — the relay client's rollback after a peer ACK timeout
//
// Host-side watermark release is covered elsewhere; this is the relay-client
// rollback, which is a different path: `pay()` signs optimistically, then waits
// for the peer's co-signature. When that round fails, sequence N+1 is already
// signed and its watermark sealed, so restoring the pre-update channel would
// leave that sequence signed-but-unusable and refuse every later payload at it
// as a double sign. Only the transport and the lease port are fakes here — the
// watermark, `updateState` and `signState` are the real modules, so the guard
// enforced is the one a wallet actually runs.
// ─────────────────────────────────────────────────────────────────────────────

const ALICE_PKD = 'aabbccddaabbccddaabbccddaabbccddaabbccddaabbccddaabbccddaabbccdd';
const BOB_PKD = '1122334411223344112233441122334411223344112233441122334411223344';

const alice: ChannelParticipant = { partyId: 'alice', publicKeyDigest: ALICE_PKD, addressIndex: 0 };
const bob: ChannelParticipant = { partyId: 'bob', publicKeyDigest: BOB_PKD, addressIndex: 1 };

function liveChannel(overrides: Partial<OmniaChannel> = {}): OmniaChannel {
  return {
    channelId: '0x' + 'ab'.repeat(32),
    fundingTxId: '0x' + 'ef'.repeat(32),
    fundingCoinId: '0x' + 'cc'.repeat(32),
    fundingScript: 'RETURN TRUE',
    programId: 'eltoo-payment',
    programVersion: 1,
    fundingAddress: '0x' + 'dd'.repeat(32),
    tokenId: '0x00',
    tokenScale: 0,
    totalValue: 1000n,
    parties: [alice, bob],
    balances: { alice: 600n, bob: 400n },
    openingBalances: { alice: 600n, bob: 400n },
    pendingHTLCs: [],
    currentSequence: 1,
    onChainSequence: 1,
    latestState: null,
    stateLog: [],
    status: 'active',
    channelType: 'direct',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as OmniaChannel;
}

function leasePort(): WotsLeaseProvider {
  let counter = 0;
  return {
    reserveKeyUse: async () => {
      counter += 1;
      return {
        reservationId: `res-${counter}`,
        indices: { addressIndex: 0, l1: 0, l2: counter % 64 },
        expiresAt: Date.now() + 60_000,
      };
    },
    commitKeyUse: async () => {},
    burnReservation: async () => {},
    releaseReservation: async () => {},
  } as unknown as WotsLeaseProvider;
}

function localSigner(): ChannelSigner {
  return {
    publicKeyDigest: ALICE_PKD,
    sign: async () => {
      const signature = new Uint8Array(1088);
      signature[0] = 1;
      return signature;
    },
  };
}

/** A swarm whose peer accepts STATE_UPDATE and never answers: the ACK never lands. */
function silentPeerSwarm(): OmniaSwarm {
  const peer = {
    sendMessage: jest.fn(async () => {}),
    onMessage: jest.fn(() => () => {}),
  } as unknown as OmniaPeer;
  return {
    advertise: jest.fn(),
    connectToPeer: jest.fn(async () => peer),
    listenForChannels: jest.fn(() => () => {}),
    broadcast: jest.fn(async () => {}),
    close: jest.fn(async () => {}),
  };
}

describe('R2-SIGN-2 relay-client ACK-timeout rollback (CONC-10)', () => {
  beforeEach(() => {
    _resetChannelWatermarks();
    setSigningJournal(undefined);
  });

  afterEach(() => {
    _resetChannelWatermarks();
    setSigningJournal(undefined);
    jest.useRealTimers();
  });

  it('keeps the signed sequence after an ACK timeout and signs a different payload later (no DoubleSignError)', async () => {
    const channelId = liveChannel().channelId;
    const channels = new Map<string, OmniaChannel>([[channelId, liveChannel()]]);
    const leaseProvider = leasePort();
    const signer = localSigner();
    const swarm = silentPeerSwarm();

    const client = createRelayOmniaClient({
      swarm,
      channels,
      localParticipant: alice,
      signer,
      leaseProvider,
      chainProvider: {} as never,
      autoAccept: false,
    });

    jest.useFakeTimers();
    const payment = client.pay({ channelId, amount: '100' }) as Promise<{
      success: boolean;
      errorCode?: string;
      error?: string;
    }>;
    // The wallet signs sequence 2 locally, then waits for the counterparty's
    // ACK. Nothing ever answers, so the 30 s co-sign timeout fires.
    await jest.advanceTimersByTimeAsync(30_000);
    const outcome = await payment;

    expect(outcome.success).toBe(false);
    expect(outcome.errorCode).toBe('PEER_NOT_COSIGNED');
    expect(outcome.error).toMatch(/timed out/);

    // R2-SIGN-2: the signed sequence is kept (not rewound to 1) so the next
    // update can advance past the sealed watermark, but the balances are the
    // pre-payment ones because nothing was co-signed.
    const rolledBack = channels.get(channelId)!;
    expect(rolledBack.currentSequence).toBe(2);
    expect(rolledBack.balances).toEqual({ alice: 600n, bob: 400n });
    expect(rolledBack.pendingProposal).toBeUndefined();

    // A later update with different balances must sign: a different payload at
    // the *sealed* sequence would be a DoubleSignError, which is exactly the
    // dead channel the old rollback produced.
    const next = await updateState(
      rolledBack,
      { newBalances: { alice: 450n, bob: 550n } },
      leaseProvider,
      signer,
    );
    expect(next.signedState.sequence).toBe(3);
    expect(next.channel.currentSequence).toBe(3);
    expect(next.channel.balances).toEqual({ alice: 450n, bob: 550n });

    await client.close();
  });
});

