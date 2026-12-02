// Read-only PoC: finalizeStateUpdateWithIndices accepts the SAME WOTS leaf for
// the update and the pre-signed settlement signature (two different digests).
const path = '/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk/packages/omnia/dist/cjs';
const { acceptChannel } = require(path + '/channel.js');
const { buildEltooScript } = require(path + '/script.js');
const { buildStateUpdate, finalizeStateUpdateWithIndices } = require(path + '/sign.js');
const { computeScriptAddress } = require('@totemsdk/core');

(async () => {
  const alice = '0x' + 'a'.repeat(64);
  const bob   = '0x' + 'b'.repeat(64);
  const localParty  = { partyId: 'alice', publicKeyDigest: alice, addressIndex: 0 };
  const remoteParty = { partyId: 'bob', publicKeyDigest: bob, addressIndex: 0 };
  const channelId = 'chan-leaf';
  const fundingScript = buildEltooScript([localParty, remoteParty], 256, { domainId: channelId });
  const proposal = {
    channelId, localParty, remoteParty, localAmount: 10n, remoteAmount: 20n,
    tokenId: '0x00', tokenScale: 0, fundingScript, programId: 'eltoo-payment', programVersion: 1,
    fundingAddress: computeScriptAddress(fundingScript), fundingTxId: 't', fundingCoinId: '0x' + 'e'.repeat(64),
    contestDelayBlocks: 256,
  };
  const channel = await acceptChannel(proposal, undefined, 0, { localPublicKeyDigest: bob });
  const unsigned = buildStateUpdate(channel, { newSequence: 0, newBalances: { ...channel.balances } }, { publicKeyDigest: bob });
  // Two DIFFERENT digests, one leaf claimed for both.
  console.log('digests differ:', Buffer.from(unsigned.updateDigest).toString('hex') !== Buffer.from(unsigned.settlementDigest).toString('hex'));
  const sameLeaf = { addressIndex: 0, l1: 0, l2: 7 };
  const state = finalizeStateUpdateWithIndices(unsigned, new Uint8Array([1]), sameLeaf, new Uint8Array([2]), sameLeaf);
  console.log('accepted update indices:', JSON.stringify(state.closePackage.update.signingIndices));
  console.log('accepted settlement indices:', JSON.stringify(state.closePackage.settlement.signingIndices));
  console.log('no throw => finalizer does not enforce leaf separation');
})().catch(e => { console.error('REJECTED:', e.message); process.exit(2); });
