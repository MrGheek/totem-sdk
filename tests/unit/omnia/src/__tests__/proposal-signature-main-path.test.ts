/**
 * R2-SIGN-1 — the MAIN inbound `CHANNEL_PROPOSAL` path must enforce OMN-162.
 *
 * OMN-162 added a proposer signature to channel proposals, but it was only
 * enforced on `CHANNEL_OPEN_COSIGN`; `_handleChannelProposal()` (the ordinary
 * opening path) accepted an unsigned proposal. These tests drive the real
 * `integration.ts` → `channel.acceptChannel()` chain over an in-memory
 * transport, so an unsigned or forged proposal must be refused and only a
 * correctly signed one ACKed.
 */

import { atomsToAmount, bytesToHex, createUnifiedChildTreeKey, serializeTreeSignature } from '@totemsdk/core';
import { createInMemoryPair } from '@totemsdk/stream-transport';
import { OmniaPeerImpl } from '../peer.js';
import { bindPeerIntegration, type ChannelStore } from '../integration.js';
import { buildEltooScript, deriveChannelDomain, scriptAddress } from '../script.js';
import { signChannelProposal } from '../channel.js';
import type { OmniaMessage } from '../messaging-types.js';
import type { ChannelProposal, ChannelSigner } from '../types.js';
import type { OmniaIntegrationConfig } from '../integration.js';

const PROPOSER_TRANSPORT = '0xproposer-transport';
const ACCEPTOR_TRANSPORT = '0xacceptor-transport';

// The proposer signs with a real unified child TreeKey: acceptChannel verifies
// the proposal signature against the proposer's public key digest.
const proposerTree = createUnifiedChildTreeKey(new Uint8Array(32).fill(7), 0);
const proposalPkd = `0x${bytesToHex(proposerTree.getPublicKey()).toLowerCase()}`;
// A second key that is NOT the proposer: used to forge a proposal signature.
const attackerTree = createUnifiedChildTreeKey(new Uint8Array(32).fill(9), 0);

const acceptorPkd = `0x${'42'.repeat(32)}`;

const proposerSigner: ChannelSigner = {
  publicKeyDigest: proposalPkd,
  async sign(payload, indices) {
    proposerTree.setUses(indices.l1 * 64 + indices.l2);
    return serializeTreeSignature(proposerTree.sign(payload)) as Uint8Array;
  },
};

const attackerSigner: ChannelSigner = {
  publicKeyDigest: `0x${bytesToHex(attackerTree.getPublicKey()).toLowerCase()}`,
  async sign(payload, indices) {
    attackerTree.setUses(indices.l1 * 64 + indices.l2);
    return serializeTreeSignature(attackerTree.sign(payload)) as Uint8Array;
  },
};

let leaf = 0;
function makeLeaseProvider() {
  return {
    async reserveKeyUse() {
      leaf += 1;
      return {
        reservationId: `reservation-${leaf}`,
        indices: { addressIndex: 0, l1: 0, l2: leaf % 64 },
        expiresAt: Date.now() + 60_000,
      };
    },
    async commitKeyUse() { /* noop */ },
    async burnReservation() { /* noop */ },
  } as never;
}

// Acceptor-side signer: only its publicKeyDigest is used, to bind the proposal
// to this host. No local signature is produced in this flow.
const acceptorSigner: ChannelSigner = {
  publicKeyDigest: acceptorPkd,
  async sign() {
    throw new Error('acceptor should not sign a proposal');
  },
};

function makeProposal(channelId: string): ChannelProposal {
  const localParty = {
    partyId: 'alice',
    publicKeyDigest: proposalPkd,
    addressIndex: 0,
    transportPubkey: PROPOSER_TRANSPORT,
  };
  const remoteParty = {
    partyId: 'bob',
    publicKeyDigest: acceptorPkd,
    addressIndex: 1,
    transportPubkey: ACCEPTOR_TRANSPORT,
  };
  return {
    channelId,
    localParty,
    remoteParty,
    localAmount: 600n,
    remoteAmount: 400n,
    tokenId: '0x00',
    fundingScript: buildEltooScript([localParty, remoteParty], undefined, { domainId: channelId }),
    programId: 'eltoo-payment',
    programVersion: 1,
    fundingTxId: '0x' + 'ff'.repeat(32),
    fundingCoinId: '0x' + 'aa'.repeat(32),
  };
}

function makeChainProvider(script: string, channelId: string) {
  const address = scriptAddress(script);
  // R2-SIGN-4 / OMN-160: a v2 funding coin carries the channel domain it was
  // funded for (STATE(103)) and sequence 0 (STATE(101)); the acceptor reads both.
  const state = [
    { port: 100, value: false },
    { port: 101, value: '0' },
    { port: 103, value: deriveChannelDomain(channelId) },
  ];
  return {
    getCoin: async (coinId: string) =>
      coinId === '0x' + 'aa'.repeat(32)
        ? {
          coinId,
          address,
          amount: atomsToAmount(1000n),
          tokenid: '0x00',
          spent: false,
          created: '1',
          state,
        }
        : null,
    getTip: async () => ({ block: 5, hash: '0x05' }),
  };
}

async function deliver(
  proposal: ChannelProposal,
  overrides: Partial<OmniaIntegrationConfig> = {},
): Promise<{ reply: OmniaMessage | undefined; store: ChannelStore; disconnect: () => void }> {
  const [sideA, sideB] = createInMemoryPair();
  // `pubkey` is this host's view of the remote peer: on the acceptor side the
  // sender is the proposer, so it carries the proposer's transport identity.
  const peerA = new OmniaPeerImpl(sideA, { pubkey: PROPOSER_TRANSPORT });
  const peerB = new OmniaPeerImpl(sideB, { pubkey: ACCEPTOR_TRANSPORT });
  const store: ChannelStore = new Map();
  const replies: OmniaMessage[] = [];
  peerB.onMessage((msg) => replies.push(msg));

  bindPeerIntegration(peerA, store, {
    signer: acceptorSigner,
    chainProvider: makeChainProvider(proposal.fundingScript, proposal.channelId),
    ...overrides,
  });

  await peerB.sendMessage({
    type: 'CHANNEL_PROPOSAL',
    channelId: proposal.channelId,
    nonce: 1,
    payload: proposal,
  } as never);

  const deadline = Date.now() + 2_000;
  while (replies.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  return {
    reply: replies.at(-1),
    store,
    disconnect: () => {
      peerA.disconnect();
      peerB.disconnect();
    },
  };
}

describe('R2-SIGN-1: CHANNEL_PROPOSAL proposer signature on the main path', () => {
  it('rejects an unsigned proposal', async () => {
    const proposal = makeProposal('chan-unsigned');
    const { reply, store, disconnect } = await deliver(proposal);
    try {
      expect(reply?.type).toBe('ERROR');
      expect((reply?.payload as { error?: string }).error).toMatch(/not signed by the proposer/);
      expect(store.has('chan-unsigned')).toBe(false);
    } finally {
      disconnect();
    }
  });

  it('rejects a proposal signed by a key that is not the proposer', async () => {
    const forged = await signChannelProposal(
      makeProposal('chan-forged'),
      attackerSigner,
      makeLeaseProvider(),
    );
    const { reply, store, disconnect } = await deliver(forged);
    try {
      expect(reply?.type).toBe('ERROR');
      expect((reply?.payload as { error?: string }).error).toMatch(/proposer signature is invalid/);
      expect(store.has('chan-forged')).toBe(false);
    } finally {
      disconnect();
    }
  });

  it('rejects a signed proposal whose terms changed after signing', async () => {
    const signed = await signChannelProposal(
      makeProposal('chan-tampered'),
      proposerSigner,
      makeLeaseProvider(),
    );
    const tampered: ChannelProposal = { ...signed, localAmount: 990n, remoteAmount: 10n };
    const { reply, store, disconnect } = await deliver(tampered);
    try {
      expect(reply?.type).toBe('ERROR');
      expect((reply?.payload as { error?: string }).error).toMatch(/proposer signature is invalid/);
      expect(store.has('chan-tampered')).toBe(false);
    } finally {
      disconnect();
    }
  });

  it('accepts a correctly signed proposal', async () => {
    const signed = await signChannelProposal(
      makeProposal('chan-signed-main'),
      proposerSigner,
      makeLeaseProvider(),
    );
    const { reply, store, disconnect } = await deliver(signed);
    try {
      expect(reply?.type).toBe('ACK');
      expect((reply?.payload as { error?: string }).error).toBeUndefined();
      expect(store.get('chan-signed-main')?.channelId).toBe('chan-signed-main');
      expect(store.get('chan-signed-main')?.status).toBe('active');
    } finally {
      disconnect();
    }
  });

  it('honours the explicit opt-out (requireProposerSignature: false)', async () => {
    const { reply, store, disconnect } = await deliver(makeProposal('chan-optout'), {
      requireProposerSignature: false,
    });
    try {
      expect(reply?.type).toBe('ACK');
      expect(store.has('chan-optout')).toBe(true);
    } finally {
      disconnect();
    }
  });
});
