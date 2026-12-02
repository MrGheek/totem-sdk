const path = require('path');
const REPO = '/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk';
const lsp = require(path.join(REPO, 'packages/omnia-lsp-provider/dist/cjs/index.js'));
const lspCore = require(path.join(REPO, 'packages/omnia-lsp/dist/cjs/index.js'));
const fs = require('fs');

const manifest = JSON.parse(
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

async function probeConcurrentQuotes() {
  const host = { openChannel: async () => ({ success: true, channelId: '0xc' }) };
  const provider = lsp.createOmniaLspProvider({ manifest, host, signQuote: async () => '0xsigned' });
  // capacity is 1000 on both sides; each quote reserves 400 provider-side.
  // 3 concurrent => 1200 > 1000 must be refused.
  const settled = await Promise.allSettled([
    provider.quote(req({ localAmount: '400', remoteAmount: '400' })),
    provider.quote(req({ localAmount: '400', remoteAmount: '400' })),
    provider.quote(req({ localAmount: '400', remoteAmount: '400' })),
  ]);
  const fulfilled = settled.filter((s) => s.status === 'fulfilled').length;
  console.log('1) 3 concurrent 400 quotes vs 1000 capacity -> fulfilled:', fulfilled);
  const seq = await provider.quote(req({ localAmount: '400', remoteAmount: '400' })).then(() => 'allowed', (e) => 'rejected');
  console.log('1b) 4th sequential quote:', seq, '(capacity is already over-committed by outstanding quotes)');
}

async function probeDoubleRedeemAfterFailedOpen() {
  let opens = 0;
  let failOnce = true;
  const host = {
    openChannel: async () => {
      opens += 1;
      if (failOnce) {
        failOnce = false;
        throw new Error('connectToPeer: peer missing from registry after connection');
      }
      return { success: true, channelId: '0xchannel-2' };
    },
  };
  const provider = lsp.createOmniaLspProvider({ manifest, host, signQuote: () => '0xsigned', verifyQuoteSignature: () => true });
  const q = await provider.quote(req());
  const first = await provider.openQuote(q, '0xcoin', { consumer }).catch((e) => ({ thrown: e.message }));
  const second = await provider.openQuote(q, '0xcoin', { consumer }).catch((e) => ({ thrown: e.message }));
  console.log('2) first redeem:', JSON.stringify(first));
  console.log('2b) second redeem of the SAME quote:', JSON.stringify(second), '| host openChannel calls =', opens);
}

async function probeSuccessWithoutChannelId() {
  const host = { openChannel: async () => ({ success: true }) };
  const provider = lsp.createOmniaLspProvider({ manifest, host, signQuote: () => '0xsigned', verifyQuoteSignature: () => true });
  const q = await provider.quote(req());
  const first = await provider.openQuote(q, '0xcoin', { consumer });
  const second = await provider.openQuote(q, '0xcoin', { consumer }).catch((e) => ({ thrown: e.message }));
  console.log('3) success-without-channelId:', JSON.stringify(first), '| retry:', JSON.stringify(second));
  // and capacity: the entry stays 'committed' with no channelId forever
  const next = await provider.quote(req({ localAmount: '500', remoteAmount: '500' })).then(() => 'allowed', (e) => 'rejected');
  console.log('3b) capacity after the stuck success:', next);
}

async function probeOutOfBandClose() {
  const host = {
    openChannel: async () => ({ success: true, channelId: '0xchannel' }),
    closeChannel: async () => ({ success: true }),
  };
  const provider = lsp.createOmniaLspProvider({ manifest, host, signQuote: () => '0xsigned', verifyQuoteSignature: () => true });
  const big = { localAmount: '450', remoteAmount: '450' };
  await provider.openQuote(await provider.quote(req(big)), '0xc', { consumer });
  const before = await provider.quote(req(big)).then(() => 'allowed', () => 'rejected');
  console.log('4) one 450 channel live (900 committed of 1000), second quote:', before);
  // channel closes on chain by the peer / unilaterally: no facade close() call
  const afterOutOfBand = await provider.quote(req(big)).then(() => 'allowed', () => 'rejected');
  console.log('4b) capacity after the channel closed out-of-band:', afterOutOfBand);
  await provider.close('0xchannel');
  console.log('4c) capacity after facade close():', await provider.quote(req(big)).then(() => 'allowed', () => 'rejected'));
}

async function probeSpliceChannelId() {
  const host = {
    openChannel: async () => ({ success: true, channelId: '0xchannel-v1' }),
    closeChannel: async () => ({ success: true }),
  };
  const provider = lsp.createOmniaLspProvider({ manifest, host, signQuote: () => '0xsigned', verifyQuoteSignature: () => true });
  const big = { localAmount: '450', remoteAmount: '450' };
  await provider.openQuote(await provider.quote(req(big)), '0xc', { consumer });
  // splice-out closes the successor channel, whose id differs from the reservation
  await provider.close('0xchannel-v2');
  console.log('5) capacity after closing the spliced successor id:', await provider.quote(req(big)).then(() => 'allowed', () => 'rejected'));
}

function probeCallerBps() {
  const m = { ...manifest, fees: { openBps: 100 } };
  for (const bps of [12.5, -1, 20000]) {
    try {
      const d = lsp.evaluateOpenRequest(m, req({ maxOpenFeeBps: bps }));
      console.log(`6) maxOpenFeeBps=${bps} -> decision allowed=${d.allowed}`);
    } catch (e) {
      console.log(`6) maxOpenFeeBps=${bps} -> THREW ${e.message}`);
    }
  }
  try {
    const d = lsp.evaluateOpenRequest({ ...manifest, fees: { openBps: 12.5 } }, req());
    console.log('6b) manifest openBps=12.5 -> allowed=' + d.allowed);
  } catch (e) {
    console.log('6b) manifest openBps=12.5 -> THREW ' + e.message);
  }
}

async function probeRankingFlatFee() {
  const withFlat = { ...manifest, providerId: 'prov-flat', fees: { openFlat: '50' } };
  const withBps = { ...manifest, providerId: 'prov-bps', fees: { openBps: 5 } };
  const cand = (m) => ({
    manifest: m,
    score: 50,
    inboundCapacity: '1000',
    outboundCapacity: '1000',
    bonded: true,
  });
  const ranked = lspCore.rankProviders([cand(withFlat), cand(withBps)], {
    tokenId: '0x00',
    amount: '100',
    direction: 'both',
    maxOpenFeeBps: 0,
  });
  console.log('7) rankProviders maxOpenFeeBps=0 ->', ranked.map((r) => r.candidate.manifest.providerId));
}

(async () => {
  await probeConcurrentQuotes();
  await probeDoubleRedeemAfterFailedOpen();
  await probeSuccessWithoutChannelId();
  await probeOutOfBandClose();
  await probeSpliceChannelId();
  probeCallerBps();
  await probeRankingFlatFee();
})();
