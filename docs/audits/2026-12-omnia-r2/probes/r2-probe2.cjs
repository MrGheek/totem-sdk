// Proof probe: the relay client's rollback restores the channel object but not
// the module-level signing guard, so the sequence stays sealed.
const base = '/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk/packages/omnia/dist/cjs';
const { updateState } = require(base + '/channel.js');
const { buildAndHashEltooScript } = require(base + '/script.js');

const ALICE_PKD = '0x' + 'aa'.repeat(32);
const BOB_PKD = '0x' + 'bb'.repeat(32);
const alice = { partyId: 'alice', publicKeyDigest: ALICE_PKD, addressIndex: 0 };
const bob = { partyId: 'bob', publicKeyDigest: BOB_PKD, addressIndex: 1 };
const { script, address } = buildAndHashEltooScript([alice, bob]);

const channel = {
  channelId: '0xprobe-guard-1',
  fundingTxId: '0xtxpow0',
  fundingCoinId: '0x' + 'aa'.repeat(32),
  fundingScript: script,
  programId: 'eltoo-payment',
  programVersion: 1,
  fundingAddress: address,
  tokenId: '0x00',
  tokenScale: 0,
  totalValue: 1000n,
  parties: [alice, bob],
  balances: { alice: 600n, bob: 400n },
  pendingHTLCs: [],
  currentSequence: 0,
  latestState: null,
  stateLog: [],
  status: 'active',
  channelType: 'direct',
  createdAt: 0,
  updatedAt: 0,
};

const signer = {
  publicKeyDigest: ALICE_PKD,
  async sign() { return new Uint8Array(1088); },
};
let l2 = 0;
const leaseProvider = {
  async reserveKeyUse() { const n = l2++; return { reservationId: `res-${n}`, indices: { addressIndex: 0, l1: 0, l2: n }, expiresAt: Date.now() + 60000 }; },
  async commitKeyUse() {},
  async burnReservation() {},
};

(async () => {
  // 1. relay-client pay(): local signature produced, channel advanced to seq 1.
  const paid = await updateState(channel, { newBalances: { alice: 500n, bob: 500n } }, leaseProvider, signer);
  console.log('1. local pay signed at sequence', paid.channel.currentSequence, 'error?', paid.error ?? 'none');

  // 2. peer ERROR / 30s timeout -> relay-client does channels.set(channelId, channel)
  //    i.e. the ORIGINAL object is restored; no guard release is possible from here.

  // 3. the user retries with a different amount from the rolled-back channel.
  try {
    const retry = await updateState(channel, { newBalances: { alice: 550n, bob: 450n } }, leaseProvider, signer);
    console.log('3. retry at seq 1 ->', retry.error ?? 'signed');
  } catch (e) {
    console.log('3. retry at seq 1 threw ->', e.constructor.name + ': ' + e.message);
  }

  // 4. even an inbound peer state at that sequence hits the same wall.
  const { signState } = require(base + '/sign.js');
  try {
    await signState(channel, { newSequence: 1, newBalances: { alice: 550n, bob: 450n } }, leaseProvider, signer);
    console.log('4. co-sign at seq 1 succeeded');
  } catch (e) {
    console.log('4. co-sign at seq 1 threw ->', e.constructor.name + ': ' + e.message);
  }

  // 5. the identical payload is still allowed, proving the guard is keyed on it.
  const again = await updateState(channel, { newBalances: { alice: 500n, bob: 500n } }, leaseProvider, signer);
  console.log('5. identical payload retry ->', again.error ?? 'signed at seq ' + again.channel.currentSequence);
})();
