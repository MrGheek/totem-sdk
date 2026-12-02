// R2 probe: settlementInclusion with a TotemNodeAdapter-shaped provider
// (no getTransaction) confirms a settlement from a pre-existing unrelated coin.
const { settlementInclusion } = require(
  '/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk/packages/omnia-host/dist/api/methods.js',
);

const chainProvider = {
  getTip: async () => ({ block: 100, hash: '0x' + '99'.repeat(32) }),
  // TotemNodeAdapter does not forward provider.getTransaction, so this is absent.
  getTransaction: undefined,
  getCoins: async ({ address }) => [
    // An old wallet coin that has nothing to do with the settlement tx.
    { coinid: 'unrelated', address, amount: '500', tokenid: '0x00', spent: false, created: '50' },
  ],
  getCoin: async () => ({ coinid: 'funding', spent: true }),
};

(async () => {
  const result = await settlementInclusion({ chainProvider }, {
    txpowId: 'settlement-tx-that-was-never-mined',
    fundingCoinId: 'funding',
    outputs: [{ address: '0xLP', amount: 100n }],
    minConfirmations: 1,
  });
  console.log('settlementInclusion ->', result);
  console.log('expected: confirmed=false (no proof the settlement tx exists)');
})();
