const path = '/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk/packages/omnia-splice/dist/cjs/index.js';
const { buildSpliceTx, spliceDraftToMinimaBytes, computeSpliceTxDigest, buildSpliceProposal } = require(path);
const { atomsToAmount } = require('/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk/packages/core/dist/cjs/index.js');
const { toRawMinima } = require('/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk/packages/omnia/dist/cjs/index.js');

const CHAN_ADDR = '0x' + 'cc'.repeat(32);
const ATTACKER = '0x' + 'ee'.repeat(32);
const ch = {
  channelId: '0xchannel1',
  fundingAddress: CHAN_ADDR,
  fundingScript: 'RETURN TRUE',
  tokenId: '0x00',
  tokenScale: 0,
  totalValue: 1000n,
  balances: { alice: 600n, bob: 400n },
  parties: [{ partyId: 'alice', publicKeyDigest: 'aa'.repeat(32) }, { partyId: 'bob', publicKeyDigest: 'bb'.repeat(32) }],
  currentSequence: 5,
  pendingHTLCs: [],
  stateLog: [],
};

// 1) splice-out with an EMPTY withdraw address: withdrawal output is dropped
const d1 = buildSpliceTx(ch, {
  type: 'splice_out', newTotalValue: 800n, newBalances: { alice: 600n, bob: 200n },
  withdrawAmount: 200n, withdrawAddress: '',
});
const b1 = spliceDraftToMinimaBytes(d1);
console.log('1) empty withdrawAddress -> outputs:', d1.outputs.length,
  'amounts:', d1.outputs.map(o => o.amount.toString()),
  'input:', d1.inputs.map(i => i.amount.toString()), 'serialized bytes:', b1.length);

// 2) splice-out with NEGATIVE withdrawAmount: output exceeds input
const d2 = buildSpliceTx(ch, {
  type: 'splice_out', newTotalValue: 1200n, newBalances: { alice: 600n, bob: 600n },
  withdrawAmount: -200n, withdrawAddress: ATTACKER,
});
console.log('2) negative withdraw -> outputs:', d2.outputs.map(o => `${o.address.slice(0, 8)}…:${o.amount}`),
  'input:', d2.inputs.map(i => i.amount.toString()));
const b2 = spliceDraftToMinimaBytes(d2);
console.log('   digest len:', computeSpliceTxDigest(d2).length, 'bytes:', b2.length);

// 3) negative per-party balance
const d3 = buildSpliceTx(ch, {
  type: 'splice_out', newTotalValue: 800n, newBalances: { alice: 1200n, bob: -400n },
  withdrawAmount: 200n, withdrawAddress: ATTACKER,
});
console.log('3) negative party balance accepted:', d3.outputs.map(o => o.amount.toString()), String(Object.entries(d3.params.newBalances)));

// 4) non-party key in the balance map
const d4 = buildSpliceTx(ch, {
  type: 'splice_out', newTotalValue: 900n, newBalances: { alice: 500n, mallory: 400n },
  withdrawAmount: 100n, withdrawAddress: ATTACKER,
});
console.log('4) non-party key accepted:', JSON.stringify(Object.keys(d4.params.newBalances)));

// 5) coloured channel (tokenScale = 2)
const chT = { ...ch, tokenId: '0x' + '11'.repeat(32), tokenScale: 2, totalValue: 10000n };
const d5 = buildSpliceTx(chT, {
  type: 'splice_out', newTotalValue: 8000n, newBalances: { alice: 4800n, bob: 3200n },
  withdrawAmount: 2000n, withdrawAddress: ATTACKER,
});
console.log('5) tokenScale=2 totalValue=10000 -> splice input serializes as', atomsToAmount(d5.inputs[0].amount),
  'MINIMA; the same amount in omnia update/settlement is', toRawMinima(d5.inputs[0].amount, 2).toString(), 'raw atoms');

// 6) does buildSpliceProposal accept a map that omits a party?
try {
  const p = buildSpliceProposal(ch, {
    type: 'splice_out', newTotalValue: 900n, newBalances: { alice: 900n },
    withdrawAmount: 100n, withdrawAddress: ATTACKER,
  }, 'aa'.repeat(32));
  console.log('6) balance map omitting party bob accepted by buildSpliceProposal; digest', p.digest.length);
} catch (e) { console.log('6) rejected:', e.message); }
