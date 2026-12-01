/**
 * R2-SET-1 — the OMN-028 replay cache must cover the `proposeSettlement`
 * fallback branch, not just the `signRequest` co-sign branch.
 *
 * `proposeSettlement()` burns a WOTS leaf with purpose
 * `settlement-seq-<sequence>`. Before the fix a duplicated SETTLEMENT_PROPOSAL
 * was signed again: two signatures (and two leaves) for one settlement at one
 * sequence. A duplicate must now be answered from the replay record and a
 * conflicting settlement for a used sequence must be refused.
 */

import { createInMemoryPair } from '@totemsdk/stream-transport';
import { OmniaPeerImpl } from '../peer.js';
import { bindPeerIntegration, type ChannelStore } from '../integration.js';
import type { OmniaMessage } from '../messaging-types.js';
import type { ChannelSigner, OmniaChannel } from '../types.js';
import type { OmniaIntegrationConfig } from '../integration.js';

const CHANNEL_ID = '0x' + 'ab'.repeat(32);
const ALICE_ADDRESS = '0x' + '11'.repeat(32);
const BOB_ADDRESS = '0x' + '22'.repeat(32);

function channel(overrides: Partial<OmniaChannel> = {}): OmniaChannel {
  return {
    channelId: CHANNEL_ID,
    fundingTxId: '0x' + 'ef'.repeat(32),
    fundingCoinId: '0x' + 'cc'.repeat(32),
    fundingScript: 'RETURN TRUE',
    programId: 'eltoo-payment',
    programVersion: 1,
    fundingAddress: '0x' + 'dd'.repeat(32),
    tokenId: '0x00',
    tokenScale: 0,
    totalValue: 1000n,
    parties: [
      {
        partyId: 'alice',
        publicKeyDigest: '0x' + '11'.repeat(32),
        addressIndex: 0,
        settlementAddress: ALICE_ADDRESS,
      },
      {
        partyId: 'bob',
        publicKeyDigest: '0x' + '22'.repeat(32),
        addressIndex: 1,
        settlementAddress: BOB_ADDRESS,
      },
    ],
    balances: { alice: 600n, bob: 400n },
    pendingHTLCs: [],
    currentSequence: 0,
    latestState: null,
    stateLog: [],
    status: 'active',
    channelType: 'direct',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  } as OmniaChannel;
}

/** Mock signer/lease pair that records every leaf it hands out. */
function makeSigner() {
  let counter = 0;
  const sign = jest.fn(async () => {
    // The integration never re-verifies its own settlement signature, so a
    // deterministic placeholder is enough to count leaf consumption.
    return new Uint8Array(64).fill(0x5a);
  });
  const signer: ChannelSigner = {
    publicKeyDigest: '0x' + '22'.repeat(32),
    sign,
  };
  const leaseProvider = {
    reserveKeyUse: jest.fn(async () => {
      counter += 1;
      return {
        reservationId: `reservation-${counter}`,
        indices: { addressIndex: 0, l1: 0, l2: counter % 64 },
        expiresAt: Date.now() + 60_000,
      };
    }),
    commitKeyUse: jest.fn(async () => { /* noop */ }),
    burnReservation: jest.fn(async () => { /* noop */ }),
  };
  return { signer, leaseProvider, signatures: sign };
}

function durableStore() {
  const data = new Map<string, unknown>();
  return {
    get: <T,>(key: string): T | null => (data.get(key) as T | undefined) ?? null,
    set: <T,>(key: string, value: T): void => { data.set(key, value); },
    data,
  };
}

interface Harness {
  send: (nonce: number, payload?: Record<string, unknown>) => Promise<OmniaMessage>;
  store: ChannelStore;
  channels: ChannelStore;
  leaseProvider: ReturnType<typeof makeSigner>['leaseProvider'];
  signer: ChannelSigner;
  disconnect: () => void;
}

async function harness(
  leaseProvider: ReturnType<typeof makeSigner>['leaseProvider'],
  signer: ChannelSigner,
  extra: Partial<OmniaIntegrationConfig> = {},
): Promise<Harness> {
  const [sideA, sideB] = createInMemoryPair();
  const peerA = new OmniaPeerImpl(sideA, { pubkey: '0xSERVER' });
  const peerB = new OmniaPeerImpl(sideB, { pubkey: '0xCLIENT' });
  // Hosts persist `localSigner` on the channel; `proposeSettlement()` falls back
  // to it when the inbound payload cannot carry a signer.
  const channels: ChannelStore = new Map([[CHANNEL_ID, { ...channel(), localSigner: signer }]]);
  bindPeerIntegration(peerA, channels, {
    leaseProvider: leaseProvider as never,
    signer,
    ...extra,
  });
  const replies: OmniaMessage[] = [];
  peerB.onMessage((msg) => replies.push(msg));

  const send = async (nonce: number, payload: Record<string, unknown> = {}) => {
    const before = replies.length;
    await peerB.sendMessage({
      type: 'SETTLEMENT_PROPOSAL',
      channelId: CHANNEL_ID,
      nonce,
      payload: {
        channelId: CHANNEL_ID,
        sequence: 0,
        partyAddresses: { alice: ALICE_ADDRESS, bob: BOB_ADDRESS },
        ...payload,
      },
    } as never);
    const deadline = Date.now() + 2_000;
    while (replies.length === before && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return replies.at(-1)!;
  };

  return {
    send,
    store: channels,
    channels,
    leaseProvider,
    signer,
    disconnect: () => {
      peerA.disconnect();
      peerB.disconnect();
    },
  };
}

describe('R2-SET-1: proposeSettlement replay guard', () => {
  it('answers a duplicated SETTLEMENT_PROPOSAL from the recorded result without signing twice', async () => {
    const { leaseProvider, signer, signatures } = makeSigner();
    const h = await harness(leaseProvider, signer);
    try {
      const first = await h.send(1);
      expect(first.type).toBe('ACK');
      expect(leaseProvider.reserveKeyUse).toHaveBeenCalledTimes(1);
      expect(signatures).toHaveBeenCalledTimes(1);
      const firstPayload = first.payload as {
        ok: boolean;
        settlementPayload: { sequence: number };
        partialState: { signatures: Record<string, Uint8Array> };
      };
      expect(firstPayload.ok).toBe(true);
      expect(firstPayload.settlementPayload.sequence).toBe(0);

      // Byte-identical replay of the same proposal.
      const second = await h.send(2);
      expect(second.type).toBe('ACK');
      // No second WOTS leaf and no second signature for the same settlement.
      expect(leaseProvider.reserveKeyUse).toHaveBeenCalledTimes(1);
      expect(signatures).toHaveBeenCalledTimes(1);
      const secondPayload = second.payload as {
        ok: boolean;
        settlementPayload: unknown;
        partialState: { signatures: Record<string, Uint8Array> };
      };
      expect(secondPayload).toEqual(firstPayload);
      expect(Array.from(secondPayload.partialState.signatures.bob))
        .toEqual(Array.from(firstPayload.partialState.signatures.bob));
    } finally {
      h.disconnect();
    }
  });

  it('refuses a different settlement for a used sequence without signing it', async () => {
    const { leaseProvider, signer, signatures } = makeSigner();
    const h = await harness(leaseProvider, signer);
    try {
      const first = await h.send(1);
      expect(first.type).toBe('ACK');

      // Same channel and sequence, different settlement terms: mutate the
      // balances the draft is rebuilt from. It must be a conflict, not a
      // second signature over a second close.
      h.channels.set(CHANNEL_ID, {
        ...channel({ balances: { alice: 500n, bob: 500n } }),
        localSigner: h.signer,
      });

      const second = await h.send(2);
      expect(second.type).toBe('ERROR');
      expect((second.payload as { error?: string }).error)
        .toMatch(/conflicting settlement request for the same channel and sequence/);
      expect(signatures).toHaveBeenCalledTimes(1);
      expect(leaseProvider.reserveKeyUse).toHaveBeenCalledTimes(1);
    } finally {
      h.disconnect();
    }
  });

  it('records the settlement in the durable replay store shared with the co-sign path', async () => {
    const { leaseProvider, signer, signatures } = makeSigner();
    const store = durableStore();
    const h = await harness(leaseProvider, signer, { settlementReplayStore: store });
    try {
      const first = await h.send(1);
      expect(first.type).toBe('ACK');
      const seqKey = `${CHANNEL_ID}:0`;
      const digest = [...store.data.keys()].find((key) => key.startsWith(`settlement-sign:${seqKey}:`));
      expect(digest).toBeDefined();
      expect(store.data.get(`settlement-seq:${seqKey}`)).toBeDefined();
      expect((store.data.get(digest!) as { kind: string }).kind).toBe('proposal');

      // A fresh process (new config, same durable store) must not sign again.
      const restarted = makeSigner();
      const h2 = await harness(restarted.leaseProvider, restarted.signer, {
        settlementReplayStore: store,
      });
      try {
        const replay = await h2.send(8);
        expect(replay.type).toBe('ACK');
        expect(restarted.signatures).not.toHaveBeenCalled();
        expect(restarted.leaseProvider.reserveKeyUse).not.toHaveBeenCalled();
        expect(replay.payload).toEqual(first.payload);
        expect(signatures).toHaveBeenCalledTimes(1);
      } finally {
        h2.disconnect();
      }
    } finally {
      h.disconnect();
    }
  });
});
