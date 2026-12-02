const { atomsToAmount } = require('@totemsdk/core');
const { recordUnilateralUpdateCoin } = require('@totemsdk/omnia');

// Channel as finalizeSplice returns it after a splice: fundingCoinId is the new
// successor coin, but latestCoinId/onChainSequence are inherited from the
// predecessor (the coin the splice spent).
const SUCC = '0x' + '77'.repeat(32);
const OLD  = '0x' + 'c1'.repeat(32);
const ADDR = '0x' + 'dd'.repeat(32);
const state = [
  { port: 100, type: 'bool', value: false },
  { port: 101, type: 'number', value: 7n },
  { port: 102, type: 'hex', value: 'aa'.repeat(32) },
];
const channel = {
  channelId: '0x' + 'ab'.repeat(32), fundingCoinId: SUCC, fundingTxId: '0x' + '99'.repeat(32),
  latestCoinId: OLD,            // <-- stale
  onChainSequence: 3,
  fundingAddress: ADDR, fundingScript: 'RETURN TRUE', tokenId: '0x00', tokenScale: 0,
  totalValue: 1500n, currentSequence: 7, status: 'closing_unilateral',
  parties: [{ partyId: 'alice' }, { partyId: 'bob' }], balances: { alice: 900n, bob: 600n },
  pendingHTLCs: [], stateLog: [], channelType: 'direct', createdAt: 1, updatedAt: 1,
  latestState: { sequence: 7, balances: { alice: 900n, bob: 600n }, pendingHTLCs: [],
    stateVariables: [{ port: 102, type: 'hex', value: 'aa'.repeat(32) }], transactionHex: '',
    signatures: {}, signingIndices: {} },
  unilateralClose: { channelId: '0x' + 'ab'.repeat(32), sequence: 7, updateTxHex: '', settlementTxHex: '',
    contestStartBlock: 100, contestDeadlineBlock: 356, status: 'update_broadcast', updateTxpowId: '0x' + '99'.repeat(32) },
};
const coin = { coinid: SUCC, address: ADDR, tokenid: '0x00', amount: atomsToAmount(1500n), spent: false, created: '101', state };
const chain = {
  getCoin: async (id) => (id === SUCC ? coin : null),
  getTip: async () => ({ block: 120 }),
  getTransaction: async (id) => ({
    txpowid: id,
    inputs: [{ coinId: SUCC }],   // the update tx really spends the successor coin
    outputs: [{ coinId: '0x' + '88'.repeat(32), address: ADDR, amount: atomsToAmount(1500n), tokenId: '0x00' }],
  }),
};
recordUnilateralUpdateCoin(channel, SUCC, chain, 1)
  .then(() => console.log('recorded (unexpected)'))
  .catch((e) => console.log('THROWS:', e.message));
