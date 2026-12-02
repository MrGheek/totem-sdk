const { createOmniaLspProvider, createMemoryQuoteLedger } = require('/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk/packages/omnia-lsp-provider/dist/cjs/index.js');
const manifest = require('/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk/packages/omnia-lsp/test-vectors/manifest.valid.json');
const NOW = 1700000000000;
const tick = () => new Promise(r => setImmediate(r));
// A ledger shaped like the documented durable implementation: every call is async I/O.
function durableLedger() {
  const m = createMemoryQuoteLedger();
  return {
    reserve: async (e) => { await tick(); m.reserve(e); },
    consume: async (id, now) => { await tick(); return m.consume(id, now); },
    release: async (id, now) => { await tick(); m.release(id, now); },
    outstanding: async (t, p, now) => { await tick(); return m.outstanding(t, p, now); },
  };
}
const sign = async (_q, p) => { await tick(); return p.termsHash; };
const base = {
  providerId: 'prov-moka-launch-1',
  consumerAddress: 'MxCONSUMER', consumerPartyId: 'party-consumer-1',
  consumerPublicKeyDigest: '0x' + '55'.repeat(32),
  tokenId: '0x00', localAmount: '100', remoteAmount: '500', direction: 'both',
};
(async () => {
  const ledger = durableLedger();
  const provider = createOmniaLspProvider({ manifest, host: { openChannel: async () => ({ success: true, channelId: 'c' }) }, signQuote: sign, now: () => NOW, quoteLedger: ledger });
  const results = await Promise.allSettled([1,2,3,4].map(() => provider.quote(base)));
  console.log(results.map(r => r.status === 'fulfilled' ? 'quote-ok' : 'rejected'));
  console.log('reserved units:', (await ledger.outstanding('0x00', 'prov-moka-launch-1', NOW)).toString(), '(capacity = 1000e18)');
})();
