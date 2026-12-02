// Read-only PoC: does acceptChannel accept a *fresh* v1 (no-domain) proposal,
// i.e. can a peer force a new channel that lacks the OMN-097 domain?
const path = '/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk/packages/omnia/dist/cjs';
const { acceptChannel } = require(path + '/channel.js');
const { buildEltooScript } = require(path + '/script.js');
const { computeScriptAddress } = require('@totemsdk/core');

(async () => {
  const alice = '0x' + 'a'.repeat(64);
  const bob   = '0x' + 'b'.repeat(64);
  const localParty  = { partyId: 'alice', publicKeyDigest: alice, addressIndex: 0, transportPubkey: '0x' + '1'.repeat(64) };
  const remoteParty = { partyId: 'bob', publicKeyDigest: bob, addressIndex: 0, transportPubkey: '0x' + '2'.repeat(64) };
  // v1: no domainId option at all.
  const fundingScript = buildEltooScript([localParty, remoteParty], 256);

  const proposal = {
    channelId: 'brand-new-channel-' + Date.now(),
    localParty, remoteParty,
    localAmount: 1000n, remoteAmount: 2000n,
    tokenId: '0x00', tokenScale: 0,
    fundingScript,
    programId: 'eltoo-payment', programVersion: 1,
    fundingAddress: computeScriptAddress(fundingScript),
    fundingTxId: 'tx', fundingCoinId: '0x' + 'e'.repeat(64),
    contestDelayBlocks: 256,
  };
  const channel = await acceptChannel(proposal, undefined, 0, {
    localPublicKeyDigest: bob,
    remoteTransportPubkey: '0x' + '1'.repeat(64),
  });
  console.log('accepted; script has STATE(103)?', /STATE\(103\)/i.test(channel.fundingScript));
  console.log('channelId used:', channel.channelId);
})().catch(e => { console.error('REJECTED:', e.message); process.exit(2); });
