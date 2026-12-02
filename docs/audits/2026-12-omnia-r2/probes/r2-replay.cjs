const { sha3_256 } = require('@totemsdk/core');
const { createOmniaCoordination } = require('@totemsdk/omnia');
const { createSpliceCoordination, quiesceChannel, proposeSpliceIn } = require('@totemsdk/omnia-splice');

const PKD_A='0x'+'aa'.repeat(32), PKD_B='0x'+'bb'.repeat(32);
function mockVerify(sig,digest,pkd){const e=sha3_256(new Uint8Array([...Buffer.from(pkd.slice(2),'hex'),...digest]));return e.length===sig.length&&e.every((b,i)=>b===sig[i]);}
function signer(pkd){return {publicKeyDigest:pkd, async sign(p){return sha3_256(new Uint8Array([...Buffer.from(pkd.slice(2),'hex'),...p]));}};}
function lease(){let c=0; const f={count:()=>c,reserveKeyUse:async()=>({reservationId:'r'+(++c),indices:{l1:c,l2:0,addressIndex:0},expiresAt:Date.now()+3600000}),commitKeyUse:async()=>{},burnReservation:async()=>{},getLocalWatermark:async(t)=>({treeId:t,addressCursor:0,l1Cursor:0,l2Cursor:0,unavailableCount:0,capacity:4096}),publishWatermark:async()=>{},syncLeaseJournal:async()=>({synced:true,conflicts:[]}),verifyLeaseCertificate:async()=>true}; return f;}
const ch={channelId:'0x'+'ab'.repeat(32),fundingTxId:'0x'+'ef'.repeat(32),fundingCoinId:'0x'+'cc'.repeat(32),
  fundingScript:'RETURN TRUE',programId:'eltoo-payment',programVersion:1,fundingAddress:'0x'+'dd'.repeat(32),
  tokenId:'0x00',tokenScale:0,totalValue:1000n,
  parties:[{partyId:'alice',publicKeyDigest:PKD_A,addressIndex:0},{partyId:'bob',publicKeyDigest:PKD_B,addressIndex:1}],
  balances:{alice:600n,bob:400n},pendingHTLCs:[],currentSequence:5,latestState:null,stateLog:[],status:'active',channelType:'direct',createdAt:1,updatedAt:1};

(async()=>{
  const a={signer:signer(PKD_A),wotsLease:lease()};
  const q=await quiesceChannel(ch,a);
  const base=await proposeSpliceIn(q,'0x'+'11'.repeat(32),500n,a,undefined,'Mx'+'dd'.repeat(20));
  const bobLease=lease();
  const splice=createSpliceCoordination({channels:new Map([[ch.channelId,q]]),leaseProvider:{signer:signer(PKD_B),wotsLease:bobLease},
    verifySignature:mockVerify, finalizeOptions:{broadcast:async()=>({txpowid:'0x'+'77'.repeat(32)})},
    proofProvider:()=>({coinProofs:[new Uint8Array([1])],scriptProofs:[new Uint8Array([2])]})});
  const store=createOmniaCoordination({}).store;
  const ctx=(p)=>({peer:{pubkey:'A'},from:'A',message:{type:'SPLICE_PROPOSAL',channelId:p.channelId,correlationId:p.spliceId,nonce:1,payload:p},
    correlationId:p.spliceId,store,policy:{autoAccept:true,ttlMs:60000},send:async()=>{},sendTo:async()=>{}});
  // identical replay (same spliceId) x3 -> 1 leaf, as OMN-201 requires
  for(let i=0;i<3;i++) await splice.handlers.SPLICE_PROPOSAL(ctx(base));
  console.log('leaves after 3 identical replays =',bobLease.count());
  // the same economics re-proposed with fresh spliceIds
  for(let i=0;i<5;i++){
    const p={...base,spliceId:'0x'+(i+1).toString(16).padStart(4,'0')+Buffer.from('ab'.repeat(14),'hex').toString('hex')};
    await splice.handlers.SPLICE_PROPOSAL(ctx(p));
  }
  console.log('leaves after 5 fresh-spliceId replays =',bobLease.count());
})();
