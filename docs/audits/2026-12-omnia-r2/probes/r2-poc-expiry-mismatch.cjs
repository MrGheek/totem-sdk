/**
 * R2 PoC: the router's expiry plan (OMN-193/194/198) and the relay forwarder's
 * contest-gap check (OMN-153) disagree by one full contest window.
 *
 * Read-only: requires the built CJS dist of both packages.
 */
const path = require('path');
const REPO = '/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk';
const { planRouteExpiry, hopTimeout, createCleartextRoutingCodec } = require(
  path.join(REPO, 'packages/omnia-router/dist/cjs/index.js'),
);
const { createMultiHopForwarder } = require(
  path.join(REPO, 'packages/omnia-relay/dist/cjs/forwarder.js'),
);

const TOKEN = '0x00';
const HASHLOCK = '0x' + '11'.repeat(32);
const SELF = '0xself';
const PREV = '0xprev';
const NEXT = '0xnext';
const T0 = 100000n; // payer's expiryBlock

// --- 1. Plan exactly as payMultiHop does (client.ts:320-343) --------------
// planChannels holds only the payer's OWN channels; onward hops are unknown.
const planChannels = new Map([
  ['in', { channelId: 'in', contestDelayBlocks: 256 }],
]);
const route = {
  hops: [
    { channelId: 'in', from: '0xpayer', to: '0xrelay1', amount: 100n, tokenId: TOKEN },
    { channelId: 'out', from: '0xrelay1', to: '0xrelay2', amount: 100n, tokenId: TOKEN },
  ],
  totalFees: 0n,
  tokenIn: TOKEN,
  tokenOut: TOKEN,
  estimatedBlocks: 4,
};
const plan = planRouteExpiry(planChannels, route, T0, route.hops.length, {
  recoveryMarginBlocks: 1,
  defaultContestDelayBlocks: 256,
  allowUnknownChannels: true,
});
if (!plan.ok) throw new Error('plan failed: ' + plan.error);
console.log('plan delta            =', plan.plan.delta.toString());
const hop1 = hopTimeout(T0, plan.plan.delta, 1);
console.log('hop0 timeout (T0)     =', T0.toString());
console.log('hop1 timeout          =', hop1.toString(), '(gap', (T0 - hop1).toString(), ')');

// --- 2. Relay 1 receives that envelope -----------------------------------
const envelope = createCleartextRoutingCodec().build([
  { channelId: 'out', to: NEXT, amount: 100n, tokenId: TOKEN, timeoutBlock: hop1 },
]);
const channels = new Map([
  ['in', {
    channelId: 'in', status: 'active', tokenId: TOKEN, contestDelayBlocks: 256,
    parties: [{ publicKeyDigest: SELF }, { publicKeyDigest: PREV }],
    balances: {}, pendingHTLCs: [{
      htlcId: 'h1', hashlock: HASHLOCK, status: 'pending', direction: 'received',
      amount: 100n, timeoutBlock: T0,
    }],
  }],
  ['out', {
    channelId: 'out', status: 'active', tokenId: TOKEN, contestDelayBlocks: 256,
    parties: [{ publicKeyDigest: SELF }, { publicKeyDigest: NEXT }],
    balances: {}, pendingHTLCs: [],
  }],
]);

const fwd = createMultiHopForwarder({
  channels,
  signer: { publicKeyDigest: SELF },
  leaseProvider: {},
  chainProvider: {},
  swarm: {},
  linkJournal: { get: () => undefined, record: () => {}, remove: () => {} },
});

fwd.forwardIncoming({
  inChannelId: 'in', inHtlcId: 'h1', hashlock: HASHLOCK, envelope,
  timeoutBlock: T0,
}).then(
  (r) => console.log('UNEXPECTED: forward accepted ->', r),
  (e) => console.log('relay rejected        :', e.message),
);
