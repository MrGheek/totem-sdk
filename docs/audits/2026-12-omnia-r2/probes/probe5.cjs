const { evaluateOpenRequest, createOmniaLspProvider } = require('/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk/packages/omnia-lsp-provider/dist/cjs/index.js');
const manifest = require('/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk/packages/omnia-lsp/test-vectors/manifest.valid.json');
const base = { providerId: 'prov-moka-launch-1', consumerAddress: 'Mx', consumerPartyId: 'p', consumerPublicKeyDigest: '0x' + '55'.repeat(32), tokenId: '0x00', localAmount: '100', remoteAmount: '100', direction: 'both' };
for (const bps of [1.5, -1, 2]) {
  try { console.log(bps, '->', JSON.stringify(evaluateOpenRequest(manifest, { ...base, maxOpenFeeBps: bps }, {}, 1700000000000))); }
  catch (e) { console.log(bps, '-> THROWS', e.message); }
}
// fractional manifest openBps (passes validateManifest) also throws
const L = require('/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk/packages/omnia-lsp/dist/cjs/index.js');
const m2 = { ...manifest, fees: { openBps: 12.5 } };
console.log('validateManifest(openBps 12.5).ok =', L.validateManifest(m2, { now: 1700000000000 }).ok);
try { console.log('evaluate ->', JSON.stringify(evaluateOpenRequest(m2, base, {}, 1700000000000))); }
catch (e) { console.log('evaluate -> THROWS', e.message); }
