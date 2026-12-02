const { observeSpliceSuccessor } = require('@totemsdk/omnia-splice');
const ADDR='0x'+'dd'.repeat(32), TOKEN='0x'+'aa'.repeat(32);
// Coloured channel: totalValue = 15_000 scaled units, tokenScale 2 => 150 raw atoms on chain.
const chain={ getCoins: async()=>[{coinid:'0x'+'77'.repeat(32),amount:150,address:ADDR,tokenid:TOKEN,spent:false,created:'1'}],
  getTip: async()=>({block:100}), getTransaction: async()=>({txpowid:'x',inputs:[],outputs:[]}) };
(async()=>{
  const raw = await observeSpliceSuccessor(chain,{address:ADDR,tokenId:TOKEN,amount:150n,timeoutMs:0,requireLineage:false});
  console.log('with raw atoms (150)      ->', raw && raw.coinId.slice(0,8));
  const scaled = await observeSpliceSuccessor(chain,{address:ADDR,tokenId:TOKEN,amount:15000n,timeoutMs:0,requireLineage:false});
  console.log('with scaled units (15000) ->', scaled);
})();
