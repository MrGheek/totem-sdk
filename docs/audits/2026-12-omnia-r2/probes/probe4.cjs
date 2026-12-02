const L = require('/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk/packages/omnia-lsp/dist/cjs/index.js');
const manifest = require('/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk/packages/omnia-lsp/test-vectors/manifest.valid.json');
const NOW = 1700000000000;
const sign = (p) => p.termsHash;
const verify = ({ signature, termsHash }) => signature === termsHash;
function quoteWithFee(openFee) {
  const base = {
    consumerAddress: 'MxCONSUMER', consumerPartyId: 'pc', consumerPublicKeyDigest: '0x' + '55'.repeat(32),
    tokenId: '0x00', localAmount: '100', remoteAmount: '500', openFee, feeBasis: 'total', expiresAt: NOW + 60000,
  };
  const terms = L.buildOpenTerms({ manifest, ...base });
  const hash = L.openTermsHash(terms);
  const q = {
    version: 'omnia-lsp/open-quote/v1', quoteId: 'q-1', providerId: manifest.providerId,
    ...base,
    providerPartyId: manifest.channel.partyId,
    providerPublicKeyDigest: manifest.channel.publicKeyDigest,
    providerSettlementAddress: manifest.channel.settlementAddress,
    termsHash: hash, signature: sign({ termsHash: hash }),
  };
  return q;
}
(async () => {
  for (const fee of ['0', '400']) {
    const r = await L.verifyOpenQuote(quoteWithFee(fee), manifest, { now: NOW, verifySignature: verify });
    console.log(`openFee=${fee} (manifest openBps=0) -> ok=${r.ok} errors=${JSON.stringify(r.errors)} terms.openFee=${r.terms && r.terms.openFee}`);
  }
  // ranking: flat-fee provider passes a bps ceiling, and malformed capacity kills the whole list
  const cand = (id, openFlat, cap) => ({
    manifest: { ...manifest, providerId: id, fees: { openBps: 0, openFlat } },
    score: 50, inboundCapacity: cap, outboundCapacity: cap,
  });
  const req = { tokenId: '0x00', amount: '100', direction: 'both', maxOpenFeeBps: 1, now: NOW };
  console.log('flat-fee candidate passes maxOpenFeeBps=1:', L.rankProviders([cand('p-flat', '50', '1000')], req).map(r => r.candidate.manifest.providerId));
  try {
    console.log('malformed capacity:', L.rankProviders([cand('good', undefined, '1000'), cand('evil', undefined, 'lots')], req).length);
  } catch (e) { console.log('malformed capacity throws:', e.constructor.name, e.message); }
  try {
    console.log('negative capacity parses as:', L.rankProviders([cand('neg', undefined, '-1.5')], { ...req, amount: '1' }).length);
  } catch (e) { console.log('negative capacity throws:', e.message); }
  console.log('over-precise capacity 1000.0000000000000000009 vs amount 1000.0000000000000000005 ->',
    L.rankProviders([cand('prec', undefined, '1000.0000000000000000009')], { ...req, amount: '1000.0000000000000000005', maxOpenFeeBps: undefined }).length);
})();
