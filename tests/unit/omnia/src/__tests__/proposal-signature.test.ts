/**
 * OMN-162 — a channel proposal must be signed by the proposer's channel key.
 * The relay (or any transport) may claim a peer identity; this signature is the
 * authorising identity for the proposal.
 */

import { bytesToHex, createUnifiedChildTreeKey, serializeTreeSignature } from '@totemsdk/core';
import { acceptChannel, signChannelProposal } from '../../../../../packages/omnia/src/channel.js';
import { buildEltooScript } from '../../../../../packages/omnia/src/script.js';
import type { ChannelProposal, ChannelSigner } from '../../../../../packages/omnia/src/types.js';

const treeKey = createUnifiedChildTreeKey(new Uint8Array(32).fill(21), 0);
const proposerPkd = `0x${bytesToHex(treeKey.getPublicKey()).toLowerCase()}`;
const acceptorPkd = `0x${'42'.repeat(32)}`;

const signer: ChannelSigner = {
  publicKeyDigest: proposerPkd,
  async sign(payload, indices) {
    treeKey.setUses(indices.l1 * 64 + indices.l2);
    return serializeTreeSignature(treeKey.sign(payload)) as Uint8Array;
  },
};

let leaf = 0;
const leaseProvider = {
  async reserveKeyUse() {
    leaf += 1;
    return {
      reservationId: `reservation-${leaf}`,
      indices: { addressIndex: 0, l1: 0, l2: leaf },
      expiresAt: Date.now() + 60_000,
    };
  },
  async commitKeyUse() {},
  async burnReservation() {},
} as never;

function proposal(): ChannelProposal {
  const channelId = 'chan-signed';
  const localParty = { partyId: 'alice', publicKeyDigest: proposerPkd, addressIndex: 0 };
  const remoteParty = { partyId: 'bob', publicKeyDigest: acceptorPkd, addressIndex: 1 };
  return {
    channelId,
    localParty,
    remoteParty,
    localAmount: 400n,
    remoteAmount: 600n,
    tokenId: '0x00',
    fundingScript: buildEltooScript([localParty, remoteParty], undefined, { domainId: channelId }),
    programId: 'eltoo-payment',
    programVersion: 1,
    fundingTxId: '0x' + 'ff'.repeat(32),
    fundingCoinId: '0x' + 'ee'.repeat(32),
  };
}

const accept = (value: ChannelProposal, requireSignature = true) =>
  acceptChannel(value, undefined, 1, {
    allowShortContestDelay: true,
    requireProposerSignature: requireSignature,
    localPublicKeyDigest: acceptorPkd,
    localSettlementAddress: value.remoteParty.settlementAddress,
  });

describe('OMN-162 proposer signature', () => {
  test('accepts a proposal signed by the proposer key', async () => {
    const signed = await signChannelProposal(proposal(), signer, leaseProvider);
    await expect(accept(signed)).resolves.toMatchObject({ channelId: 'chan-signed' });
  });

  test('refuses an unsigned proposal when a signature is required', async () => {
    await expect(accept(proposal())).rejects.toThrow(/not signed by the proposer/);
  });

  test('refuses a proposal whose terms changed after signing', async () => {
    const signed = await signChannelProposal(proposal(), signer, leaseProvider);
    const tampered: ChannelProposal = { ...signed, localAmount: 500n, remoteAmount: 500n };
    await expect(accept(tampered)).rejects.toThrow(/proposer signature is invalid/);
  });
});
