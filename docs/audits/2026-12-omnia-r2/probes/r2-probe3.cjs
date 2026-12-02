// Proof probe: stateRequestKey collides for two states that differ in fields the
// signed commitment DOES cover (direction / htlcAddress).
const base = '/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk/packages/omnia/dist/cjs';
const { sha3_256, bytesToHex } = require('/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk/packages/core/dist/cjs/index.js');
const { computeStateCommitmentV2 } = require(base + '/transactions.js');

// verbatim copy of integration.ts:191-204
function stateRequestKey(channelId, state) {
  const htlcs = [...(Array.isArray(state.pendingHTLCs) ? state.pendingHTLCs : [])]
    .map((h) => [h.htlcId, h.amount.toString(), h.hashlock.toLowerCase(), h.timeoutBlock.toString(), h.status].join(':'))
    .sort();
  const balances = Object.entries(state.balances ?? {}).map(([k, v]) => `${k}:${String(v)}`).sort();
  const commitment = bytesToHex(sha3_256(new TextEncoder().encode([
    channelId,
    String(state.sequence),
    balances.join(','),
    htlcs.join(','),
    JSON.stringify(state.programTransition ?? null, (_key, value) => (typeof value === 'bigint' ? `${value.toString()}n` : value)),
  ].join('|'))));
  return `${channelId}:${state.sequence}:${commitment}`;
}

const channel = {
  channelId: '0xc0ffee',
  fundingAddress: '0x' + 'dd'.repeat(32),
  fundingScript: 'RETURN TRUE',
  tokenId: '0x00',
  tokenScale: 0,
  totalValue: 1000n,
};

const htlc = (over) => ({
  htlcId: 'h1', amount: 100n, hashlock: '0x' + 'ab'.repeat(32), timeoutBlock: 500n,
  direction: 'offered', htlcAddress: '0x' + '01'.repeat(32),
  senderPublicKeyDigest: '0x' + '11'.repeat(32), recipientPublicKeyDigest: '0x' + '22'.repeat(32),
  status: 'pending', ...over,
});

const s1 = { sequence: 1, balances: { a: 450n, b: 450n }, pendingHTLCs: [htlc({})] };
const s2 = { sequence: 1, balances: { a: 450n, b: 450n }, pendingHTLCs: [htlc({ htlcAddress: '0x' + '02'.repeat(32) })] };
const s3 = { sequence: 1, balances: { a: 450n, b: 450n }, pendingHTLCs: [htlc({ direction: 'received' })] };

const k1 = stateRequestKey(channel.channelId, s1);
console.log('key(s1) == key(s2 redirected payout addr)?', k1 === stateRequestKey(channel.channelId, s2));
console.log('key(s1) == key(s3 flipped direction)?   ', k1 === stateRequestKey(channel.channelId, s3));
const c1 = Buffer.from(computeStateCommitmentV2(channel, 1, s1.balances, s1.pendingHTLCs)).toString('hex');
const c2 = Buffer.from(computeStateCommitmentV2(channel, 1, s2.balances, s2.pendingHTLCs)).toString('hex');
const c3 = Buffer.from(computeStateCommitmentV2(channel, 1, s3.balances, s3.pendingHTLCs)).toString('hex');
console.log('commitment(s1) == commitment(s2)?', c1 === c2);
console.log('commitment(s1) == commitment(s3)?', c1 === c3);
