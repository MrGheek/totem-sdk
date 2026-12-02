const path = require('path');
const REPO = '/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk';
const lsp = require(path.join(REPO, 'packages/omnia-lsp-provider/dist/cjs/index.js'));
const fs = require('fs');

const base = JSON.parse(
  fs.readFileSync(path.join(REPO, 'packages/omnia-lsp/test-vectors/manifest.valid.json'), 'utf8'),
);

const req = (over = {}) => ({
  providerId: 'prov-moka-launch-1',
  consumerAddress: 'MxCONSUMER000000000000000000000000000000000000000000000000000001',
  consumerPartyId: 'party-consumer-1',
  consumerPublicKeyDigest: `0x${'55'.repeat(32)}`,
  consumerSettlementAddress: 'MxCONSUMER000000000000000000000000000000000000000000000000000001',
  tokenId: '0x00',
  localAmount: '100',
  remoteAmount: '100',
  direction: 'both',
  ...over,
});

const consumer = {
  address: req().consumerAddress,
  partyId: req().consumerPartyId,
  publicKeyDigest: req().consumerPublicKeyDigest,
};

async function fundsAggregation() {
  // capacity 10000 both sides, but the provider only has 1000 spendable.
  const manifest = {
    ...base,
    assets: [{ ...base.assets[0], inboundCapacity: '10000', outboundCapacity: '10000', maxChannel: '5000' }],
  };
  let opens = 0;
  const provider = lsp.createOmniaLspProvider({
    manifest,
    host: { openChannel: async () => ({ success: true, channelId: `0xc${++opens}` }) },
    signQuote: () => '0xsigned',
    verifyQuoteSignature: () => true,
    policy: { availableProviderFunds: '1000' },
  });
  for (let i = 0; i < 3; i += 1) {
    const q = await provider.quote(req({ localAmount: '500', remoteAmount: '500' }));
    const r = await provider.openQuote(q, '0xcoin', { consumer });
    console.log(`A) open #${i + 1} with availableProviderFunds=1000:`, JSON.stringify(r));
  }
}

async function stuckCommit() {
  const manifest = { ...base, assets: [{ ...base.assets[0], inboundCapacity: '1000', outboundCapacity: '1000' }] };
  const provider = lsp.createOmniaLspProvider({
    manifest,
    // host reports success but no channelId (allowed by the port type)
    host: { openChannel: async () => ({ success: true }) },
    signQuote: () => '0xsigned',
    verifyQuoteSignature: () => true,
  });
  const q = await provider.quote(req({ localAmount: '500', remoteAmount: '500' }));
  console.log('B) open with success-but-no-channelId:', JSON.stringify(await provider.openQuote(q, '0xc', { consumer })));
  console.log('B2) retry same quote:', JSON.stringify(await provider.openQuote(q, '0xc', { consumer })));
  console.log('B3) next 500 quote:', await provider.quote(req({ localAmount: '500', remoteAmount: '500' })).then(() => 'allowed', () => 'rejected'));
  console.log('B4) next 200 quote:', await provider.quote(req({ localAmount: '200', remoteAmount: '200' })).then(() => 'allowed', () => 'rejected'), '(500 units are stuck as committed)');
}

async function outOfBandClose() {
  const manifest = { ...base, assets: [{ ...base.assets[0], inboundCapacity: '1000', outboundCapacity: '1000' }] };
  let n = 0;
  const provider = lsp.createOmniaLspProvider({
    manifest,
    host: {
      openChannel: async () => ({ success: true, channelId: `0xchan${++n}` }),
      closeChannel: async () => ({ success: true }),
    },
    signQuote: () => '0xsigned',
    verifyQuoteSignature: () => true,
  });
  const big = req({ localAmount: '450', remoteAmount: '450' });
  await provider.openQuote(await provider.quote(big), '0xcoin', { consumer });
  await provider.openQuote(await provider.quote(big), '0xcoin', { consumer });
  console.log('C) two 450 channels opened (900 of 1000 committed); third 450 quote:',
    await provider.quote(big).then(() => 'allowed', () => 'rejected'));
  // the first channel is closed on chain by the peer / by unilateral close:
  // no facade close() call happens, so releaseChannel is never invoked
  console.log('C2) after one channel closed out-of-band, third 450 quote:',
    await provider.quote(big).then(() => 'allowed', () => 'rejected'));
  await provider.close('0xchan1');
  console.log('C3) after provider.close("0xchan1"):',
    await provider.quote(big).then(() => 'allowed', () => 'rejected'));
}

async function spliceId() {
  const manifest = { ...base, assets: [{ ...base.assets[0], inboundCapacity: '1000', outboundCapacity: '1000', maxChannel: '1000' }] };
  const provider = lsp.createOmniaLspProvider({
    manifest,
    host: {
      openChannel: async () => ({ success: true, channelId: '0xchannel-v1' }),
      closeChannel: async () => ({ success: true }),
    },
    signQuote: () => '0xsigned',
    verifyQuoteSignature: () => true,
  });
  const big = req({ localAmount: '900', remoteAmount: '900' });
  await provider.openQuote(await provider.quote(big), '0xcoin', { consumer });
  // splice-out produces a successor channel with a new id; the reservation still
  // names 0xchannel-v1. Closing the live successor does not release it.
  await provider.close('0xchannel-v2');
  console.log('D) capacity after closing the post-splice successor id:',
    await provider.quote(req({ localAmount: '200', remoteAmount: '200' })).then(() => 'allowed', () => 'rejected'),
    '(900 units remain committed against a closed channel)');
}

async function leaseFeeCeiling() {
  const manifest = { ...base, fees: { openBps: 0, leaseBps: 500 }, terms: { ...base.terms, lease: true } };
  const provider = lsp.createOmniaLspProvider({
    manifest,
    host: { openChannel: async () => ({ success: true, channelId: '0xc' }) },
    signQuote: () => '0xsigned',
  });
  const d = lsp.evaluateOpenRequest(manifest, req({ lease: true, maxOpenFeeBps: 0 }));
  const q = await provider.quote(req({ lease: true, maxOpenFeeBps: 0 }));
  console.log('E) lease quote under maxOpenFeeBps=0 -> allowed:', d.allowed, '| openFee:', q.openFee, 'leaseFee:', q.leaseFee);
  const v = await require(path.join(REPO, 'packages/omnia-lsp/dist/cjs/index.js')).verifyOpenQuote(q, manifest, { verifySignature: () => true, now: Date.now(), maxOpenFeeBps: 0 });
  console.log('E2) verifyOpenQuote with maxOpenFeeBps=0:', v.ok, v.errors, '| totalFee', q.openFee, '+', q.leaseFee);
  const v2 = await require(path.join(REPO, 'packages/omnia-lsp/dist/cjs/index.js')).verifyOpenQuote(q, manifest, { verifySignature: () => true, now: Date.now(), maxOpenFee: '0' });
  console.log('E3) same quote with maxOpenFee="0" (total):', v2.ok, v2.errors);
}

(async () => {
  await fundsAggregation();
  await stuckCommit();
  await outOfBandClose();
  await spliceId();
  await leaseFeeCeiling();
})();
