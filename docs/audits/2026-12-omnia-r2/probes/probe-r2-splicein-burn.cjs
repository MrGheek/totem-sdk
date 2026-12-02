// R2 probe: a splice_in proposal that carries withdrawAmount burns the value
// instead of paying it out, and still passes validateProposalParams + draft binding.
const path = '/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk/packages/omnia-splice/dist/cjs/index.js';
const s = require(path);
const core = require('/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk/packages/core/dist/cjs/index.js');

const HEX = (b) => '0x' + b.repeat(32);
const ADDR = (b) => 'Mx' + b.repeat(20);
const A = core.amountToAtoms;
const PKD_A = HEX('11');
const PKD_B = HEX('22');
const WITHDRAW_ADDR = ADDR('e1');

const ch = {
  channelId: HEX('ab'),
  fundingTxId: HEX('ef'),
  fundingCoinId: HEX('cc'),
  latestCoinId: HEX('cd'),
  fundingScript: 'RETURN TRUE',
  programId: 'eltoo-payment',
  programVersion: 1,
  fundingAddress: ADDR('dd'),
  tokenId: '0x00',
  tokenScale: 0,
  totalValue: A('10'),
  parties: [
    { partyId: 'alice', publicKeyDigest: PKD_A, addressIndex: 0 },
    { partyId: 'bob', publicKeyDigest: PKD_B, addressIndex: 1 },
  ],
  balances: { alice: A('4'), bob: A('6') },
  pendingHTLCs: [],
  currentSequence: 5,
  latestState: null,
  stateLog: [],
  status: 'quiesced',
  channelType: 'direct',
  createdAt: 1,
  updatedAt: 1,
};

// alice adds a 10-coin and "withdraws" 10 in the same splice_in proposal.
const params = {
  type: 'splice_in',
  newTotalValue: A('10'),
  newBalances: { alice: A('4'), bob: A('6') },
  additionalCoinId: HEX('99'),
  additionalCoinAddress: ADDR('ee'),
  additionalAmount: A('10'),
  withdrawAmount: A('10'),
  withdrawAddress: WITHDRAW_ADDR,
};

let unsigned;
try {
  unsigned = s.buildSpliceProposal(ch, params, PKD_A);
} catch (e) {
  console.log('buildSpliceProposal THREW:', e.message);
  process.exit(0);
}
const draft = unsigned.spliceTxDraft;
const inTotal = draft.inputs.reduce((a, i) => a + i.amount, 0n);
const outTotal = draft.outputs.reduce((a, o) => a + o.amount, 0n);
console.log('draft inputs :', draft.inputs.map((i) => `${i.address}=${i.amount}`).join(', '));
console.log('draft outputs:', draft.outputs.map((o) => `${o.address}=${o.amount}`).join(', '));
console.log('in/out atoms :', inTotal, '/', outTotal, ' burned:', inTotal - outTotal);
console.log('withdrawal output present:', draft.outputs.some((o) => o.address === WITHDRAW_ADDR));

const proposal = {
  ...unsigned,
  proposerSignature: new Uint8Array([1]),
  proposerReservationId: 'res-1',
  proposerSigningIndices: { l1: 0, l2: 0, addressIndex: 0 },
  proposedAt: Date.now(),
};
const ids = s.validateSpliceProposal(ch, proposal, PKD_B, () => true);
console.log('validateSpliceProposal ACCEPTED:', JSON.stringify(ids));
