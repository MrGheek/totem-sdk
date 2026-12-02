const { sha3_256 } = require('@totemsdk/core');
const { MAX_HASH } = require('@totemsdk/txpow');
const { _resetChannelWatermarks } = require('@totemsdk/omnia');
const { quiesceChannel, proposeSpliceIn, acceptSplice, finalizeSplice } = require('@totemsdk/omnia-splice');
const PKD_A='0x'+'aa'.repeat(32), PKD_B='0x'+'bb'.repeat(32);
function mockVerify(sig,digest,pkd){const e=sha3_256(new Uint8Array([...Buffer.from(pkd.slice(2),'hex'),...digest]));return e.length===sig.length&&e.every((b,i)=>b===sig[i]);}
function signer(pkd){return {publicKeyDigest:pkd, async sign(p){return sha3_256(new Uint8Array([...Buffer.from(pkd.slice(2),'hex'),...p]));}};}
function lease(){let c=0; return {reserveKeyUse:async()=>({reservationId:'r'+(++c),indices:{l1:c,l2:0,addressIndex:0},expiresAt:Date.now()+3600000}),commitKeyUse:async()=>{},burnReservation:async()=>{},getLocalWatermark:async(t)=>({treeId:t,addressCursor:0,l1Cursor:0,l2Cursor:0,unavailableCount:0,capacity:4096}),publishWatermark:async()=>{},syncLeaseJournal:async()=>({synced:true,conflicts:[]}),verifyLeaseCertificate:async()=>true};}
const ADDR='0x'+'dd'.repeat(32);
const base={channelId:'0x'+'ab'.repeat(32),fundingTxId:'0x'+'ef'.repeat(32),fundingCoinId:'0x'+'cc'.repeat(32),
  latestCoinId:'0x'+'c1'.repeat(32),fundingScript:'RETURN TRUE',programId:'eltoo-payment',programVersion:1,
  fundingAddress:ADDR,tokenId:'0x00',tokenScale:0,totalValue:1000n,
  parties:[{partyId:'alice',publicKeyDigest:PKD_A,addressIndex:0},{partyId:'bob',publicKeyDigest:PKD_B,addressIndex:1}],
  balances:{alice:600n,bob:400n},pendingHTLCs:[],currentSequence:5,latestState:null,stateLog:[],status:'active',channelType:'direct',createdAt:1,updatedAt:1};
const obs=(pred,succ,amt,txid)=>({getCoins:async()=>[{coinid:succ,amount:amt,address:ADDR,tokenid:'0x00',spent:false,created:'1'}],
  getTip:async()=>({block:100}),
  getTransaction:async(id)=>({txpowid:id,inputs:[{coinId:pred}],outputs:[{coinId:succ,address:ADDR,amount:String(amt),tokenId:'0x00'}]})});
(async()=>{
  _resetChannelWatermarks();
  const a={signer:signer(PKD_A),wotsLease:lease()}, b={signer:signer(PKD_B),wotsLease:lease()};
  const ch=JSON.parse(JSON.stringify({...base,totalValue:'1000',balances:undefined}));
  const chn={...base};
  const q1=await quiesceChannel(chn,a);
  const p1=await proposeSpliceIn(q1,'0x'+'11'.repeat(32),500n,a,undefined,'Mx'+'dd'.repeat(20));
  const a1=await acceptSplice(q1,p1,b,{verifySignature:mockVerify});
  const S1='0x'+'77'.repeat(32);
  const s1=await finalizeSplice(q1,p1,a1,{mineDifficulty:MAX_HASH,verifySignature:mockVerify,proposerLeaseProvider:a.wotsLease,acceptorLeaseProvider:b.wotsLease,
    coinProofs:[new Uint8Array([1])],scriptProofs:[new Uint8Array([2])],broadcast:async()=>({txpowid:'0x'+'99'.repeat(32)}),chainProvider:obs('0x'+'c1'.repeat(32),S1,1500,'0x'+'99'.repeat(32))});
  console.log('splice #1:',s1.status,'coin',s1.fundingCoinId.slice(0,8),'latestCoinId',String(s1.latestCoinId).slice(0,8));
  // Now splice the successor again. The honest predecessor is the successor coin S1.
  _resetChannelWatermarks();
  const q2=await quiesceChannel(s1,a);
  const p2=await proposeSpliceIn(q2,'0x'+'11'.repeat(32)+'22',200n,a,undefined,'Mx'+'dd'.repeat(20));
  const a2=await acceptSplice(q2,p2,b,{verifySignature:mockVerify});
  const S2='0x'+'88'.repeat(32);
  const s2=await finalizeSplice(q2,p2,a2,{mineDifficulty:MAX_HASH,verifySignature:mockVerify,proposerLeaseProvider:a.wotsLease,acceptorLeaseProvider:b.wotsLease,
    coinProofs:[new Uint8Array([1])],scriptProofs:[new Uint8Array([2])],broadcast:async()=>({txpowid:'0x'+'aa'.repeat(32)}),chainProvider:obs(S1,S2,1700,'0x'+'aa'.repeat(32))});
  console.log('splice #2:',s2.status, s2.spliceObservationError ? '- '+s2.spliceObservationError : '');
  console.log('splice #2 fundingCoinId =',s2.fundingCoinId.slice(0,12),'(real successor coin is',S2.slice(0,12)+')');
})();
