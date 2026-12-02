const { sha3_256 } = require('@totemsdk/core');
const { MAX_HASH } = require('@totemsdk/txpow');
const { _resetChannelWatermarks, DefaultEltooPaymentProgram } = require('@totemsdk/omnia');
const { quiesceChannel, proposeSpliceIn, acceptSplice, finalizeSplice } = require('@totemsdk/omnia-splice');

const PKD_A='0x'+'aa'.repeat(32), PKD_B='0x'+'bb'.repeat(32);
function mockVerify(sig,digest,pkd){const e=sha3_256(new Uint8Array([...Buffer.from(pkd.slice(2),'hex'),...digest]));return e.length===sig.length&&e.every((b,i)=>b===sig[i]);}
function signer(pkd){return {publicKeyDigest:pkd, async sign(p){return sha3_256(new Uint8Array([...Buffer.from(pkd.slice(2),'hex'),...p]));}};}
function lease(){let c=0;return {reserveKeyUse:async()=>({reservationId:'r'+(++c),indices:{l1:c,l2:0,addressIndex:0},expiresAt:Date.now()+3600000}),commitKeyUse:async()=>{},burnReservation:async()=>{},getLocalWatermark:async(t)=>({treeId:t,addressCursor:0,l1Cursor:0,l2Cursor:0,unavailableCount:0,capacity:4096}),publishWatermark:async()=>{},syncLeaseJournal:async()=>({synced:true,conflicts:[]}),verifyLeaseCertificate:async()=>true};}

(async()=>{
  _resetChannelWatermarks();
  const LIVE='0x'+'c1'.repeat(32);
  const ch={channelId:'0x'+'ab'.repeat(32),fundingTxId:'0x'+'ef'.repeat(32),fundingCoinId:'0x'+'cc'.repeat(32),
    latestCoinId:LIVE,onChainSequence:3,fundingScript:'RETURN TRUE',programId:DefaultEltooPaymentProgram.id,programVersion:DefaultEltooPaymentProgram.version,
    fundingAddress:'0x'+'dd'.repeat(32),tokenId:'0x00',tokenScale:0,totalValue:1000n,
    parties:[{partyId:'alice',publicKeyDigest:PKD_A,addressIndex:0,settlementAddress:'0x'+'a1'.repeat(32)},{partyId:'bob',publicKeyDigest:PKD_B,addressIndex:1,settlementAddress:'0x'+'b1'.repeat(32)}],
    balances:{alice:600n,bob:400n},pendingHTLCs:[],currentSequence:5,latestState:null,stateLog:[],status:'active',channelType:'direct',createdAt:1,updatedAt:1};
  const a={signer:signer(PKD_A),wotsLease:lease()}, b={signer:signer(PKD_B),wotsLease:lease()};
  const q=await quiesceChannel(ch,a);
  const proposal=await proposeSpliceIn(q,'0x'+'11'.repeat(32),500n,a,undefined,'Mx'+'dd'.repeat(20));
  const acc=await acceptSplice(q,proposal,b,{verifySignature:mockVerify});
  const SUCC='0x'+'77'.repeat(32);
  const obs={getCoins:async()=>[{coinid:SUCC,amount:1500,address:ch.fundingAddress,tokenid:'0x00',spent:false,created:'1'}],
    getTip:async()=>({block:100}),
    getTransaction:async(id)=>({txpowid:id,inputs:[{coinId:LIVE}],outputs:[{coinId:SUCC,address:ch.fundingAddress,amount:'1500',tokenId:'0x00'}]})};
  const spliced=await finalizeSplice(q,proposal,acc,{mineDifficulty:MAX_HASH,verifySignature:mockVerify,proposerLeaseProvider:a.wotsLease,acceptorLeaseProvider:b.wotsLease,coinProofs:[new Uint8Array([1])],scriptProofs:[new Uint8Array([2])],broadcast:async()=>({txpowid:'0x'+'99'.repeat(32)}),chainProvider:obs});
  console.log('status           =',spliced.status);
  console.log('fundingCoinId    =',spliced.fundingCoinId.slice(0,10),' (observed successor',SUCC.slice(0,10)+')');
  console.log('latestCoinId     =',String(spliced.latestCoinId).slice(0,10),'<-- inherited predecessor coin, spent by this splice');
  console.log('onChainSequence  =',spliced.onChainSequence,'(successor coin sequence =',spliced.currentSequence,')');
  const { buildSettlementSigningRequest } = require('@totemsdk/omnia');
  const req = buildSettlementSigningRequest(spliced);
  console.log('cooperative settlement sequence =', req.sequence, '(must equal the coin state 101 =', spliced.currentSequence, 'for ASSERT SEQUENCE EQ PREVSEQUENCE)');
})();
