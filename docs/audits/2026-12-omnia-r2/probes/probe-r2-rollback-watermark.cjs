// R2 probe: after a quiesce (the OMN-131 "rollback" case) the process-global
// signing watermark stays at sequence+1 with the quiesce payload. The restored
// channel (same sequence, same object) can then never sign a different state at
// that sequence: every later updateState throws DoubleSignError.
const repo = '/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk';
const omnia = require(repo + '/packages/omnia/dist/cjs/index.js');
const splice = require(repo + '/packages/omnia-splice/dist/cjs/index.js');
const core = require(repo + '/packages/core/dist/cjs/index.js');

const HEX = (b) => '0x' + b.repeat(32);
const ADDR = (b) => 'Mx' + b.repeat(20);
const PKD_A = HEX('11');
const PKD_B = HEX('22');

function signer(pkd) {
  return {
    publicKeyDigest: pkd,
    async sign(payload) {
      return core.sha3_256(new Uint8Array([...Buffer.from(pkd.slice(2), 'hex'), ...payload]));
    },
  };
}
function wotsLease() {
  let c = 0;
  return {
    reserveKeyUse: async () => ({ reservationId: `r-${++c}`, indices: { l1: c, l2: 0, addressIndex: 0 }, expiresAt: Date.now() + 3600_000 }),
    commitKeyUse: async () => {},
    burnReservation: async () => {},
    getLocalWatermark: async (treeId) => ({ treeId, addressCursor: 0, l1Cursor: 0, l2Cursor: 0, unavailableCount: 0, capacity: 4096 }),
    publishWatermark: async () => {},
  };
}

function channel() {
  return {
    channelId: HEX('ab'),
    fundingTxId: HEX('ef'),
    fundingCoinId: HEX('cc'),
    fundingScript: 'RETURN TRUE',
    programId: omnia.DefaultEltooPaymentProgram.id,
    programVersion: omnia.DefaultEltooPaymentProgram.version,
    fundingAddress: HEX('dd'),
    tokenId: '0x00',
    tokenScale: 0,
    totalValue: 1000n,
    parties: [
      { partyId: 'alice', publicKeyDigest: PKD_A, addressIndex: 0 },
      { partyId: 'bob', publicKeyDigest: PKD_B, addressIndex: 1 },
    ],
    balances: { alice: 600n, bob: 400n },
    pendingHTLCs: [],
    currentSequence: 5,
    latestState: null,
    stateLog: [],
    status: 'active',
    channelType: 'direct',
    createdAt: 1,
    updatedAt: 1,
  };
}

(async () => {
  omnia._resetChannelWatermarks();
  const lp = { signer: signer(PKD_A), wotsLease: wotsLease() };
  const ch = channel();

  const quiesced = await splice.quiesceChannel(ch, lp);
  console.log('quiesce ok: status=%s sequence=%d (watermark should now be at %d)', quiesced.status, quiesced.currentSequence, ch.currentSequence + 1);

  // This is the state the OMN-131 rollback restores: the original object,
  // untouched, still at sequence 5. Try a normal payment from it.
  console.log('rollback restores channel sequence:', ch.currentSequence, 'status:', ch.status);
  try {
    const r = await omnia.updateState(ch, { newBalances: { alice: 500n, bob: 500n } }, lp.wotsLease, lp.signer);
    console.log('post-rollback updateState result:', r.error ? `error=${r.error}` : 'SUCCESS');
  } catch (e) {
    console.log('post-rollback updateState THREW:', e.constructor.name, '-', e.message);
  }

  // Control: same sequence, same payload as the quiesce is still allowed.
  try {
    const r = await omnia.updateState(ch, { newBalances: { alice: 600n, bob: 400n } }, lp.wotsLease, lp.signer);
    console.log('re-quiesce payload at same sequence:', r.error ? `error=${r.error}` : 'SUCCESS');
  } catch (e) {
    console.log('re-quiesce payload at same sequence THREW:', e.constructor.name);
  }
})();
