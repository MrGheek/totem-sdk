/* omnia-lsp R2 probe A: concurrent capacity admission (unique filename). */
const path = require('node:path');
const REPO = '/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk';
const provider = require(path.join(REPO, 'packages/omnia-lsp-provider/dist/cjs/index.js'));
const manifestJson = require(path.join(REPO, 'packages/omnia-lsp/test-vectors/manifest.valid.json'));

const NOW = 1_700_000_000_000;
const signWithHash = (_q, payload) => payload.termsHash;
const verifyHash = ({ signature, termsHash }) => signature === termsHash;

const baseRequest = {
  providerId: manifestJson.providerId,
  consumerAddress: 'MxCONSUMER000000000000000000000000000000000000000000000000000001',
  consumerPartyId: 'party-consumer-1',
  consumerPublicKeyDigest: '0x' + '55'.repeat(32),
  consumerSettlementAddress: 'MxCONSUMER000000000000000000000000000000000000000000000000000001',
  tokenId: '0x00',
  localAmount: '100',
  remoteAmount: '100',
  direction: 'both',
};

function manifest() {
  const m = JSON.parse(JSON.stringify(manifestJson));
  m.assets = [{ ...m.assets[0], minChannel: '1', maxChannel: '1000', inboundCapacity: '1000', outboundCapacity: '1000' }];
  return m;
}

function facade(ledger) {
  return provider.createOmniaLspProvider({
    manifest: manifest(),
    host: { openChannel: async () => ({ success: true, channelId: '0xc' }) },
    signQuote: signWithHash,
    verifyQuoteSignature: verifyHash,
    now: () => NOW,
    quoteLedger: ledger,
  });
}

(async () => {
  const out = [];
  const req = { ...baseRequest, localAmount: '400', remoteAmount: '400' };

  const ledgerSeq = provider.createMemoryQuoteLedger();
  const pSeq = facade(ledgerSeq);
  const seq = [];
  for (let i = 0; i < 3; i += 1) {
    seq.push(await pSeq.quote(req).then(() => 'ok', (e) => String(e.message)));
  }
  out.push('sequential_three_400: ' + JSON.stringify(seq));
  out.push('sequential_outstanding: ' + String(await ledgerSeq.outstanding('0x00', manifestJson.providerId, NOW)));

  const ledgerConc = provider.createMemoryQuoteLedger();
  const pConc = facade(ledgerConc);
  const conc = await Promise.allSettled([pConc.quote(req), pConc.quote(req), pConc.quote(req)]);
  out.push('concurrent_three_400: ' + JSON.stringify(conc.map((r) => r.status)));
  out.push('concurrent_outstanding: ' + String(await ledgerConc.outstanding('0x00', manifestJson.providerId, NOW)));
  out.push('capacity: 1000');
  console.log(out.join('\n'));
})().catch((e) => { console.error('PROBE FAILED', e); process.exit(1); });
