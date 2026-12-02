const { sha3_256 } = require('@totemsdk/core');
const { createOmniaCoordination, _resetChannelWatermarks } = require('@totemsdk/omnia');
const { createSpliceCoordination, quiesceChannel, proposeSpliceIn } = require('@totemsdk/omnia-splice');
const PKD_A='0x'+'aa'.repeat(32), PKD_B='0x'+'bb'.repeat(32);
function mockVerify(sig,digest,pkd){const e=sha3_256(new Uint8Array([...Buffer.from(pkd.slice(2),'hex'),...digest]));return e.length===sig.length&&e.every((b,i)=>b===sig[i]);}
function signer(pkd){return {publicKeyDigest:pkd, async sign(p){return sha3_256(new Uint8Array([...Buffer.from(pkd.slice(2),'hex'),...p]));}};}
function lease(){let c=0; return {reserveKeyUse:async()=>({reservationId:'r'+(++c),indices:{l1:c,l2:0,addressIndex:0},expiresAt:Date.now()+3600000}),commitKeyUse:async()=>{},burnReservation:async()=>{},getLocalWatermark:async(t)=>({treeId:t,addressCursor:0,l1Cursor:0,l2Cursor:0,unavailableCount:0,capacity:4096}),publishWatermark:async()=>{},syncLeaseJournal:async()=>({synced:true,conflicts:[]}),verifyLeaseCertificate:async()=>true};}
const ch={channelId:'0x'+'ab'.repeat(32),fundingTxId:'0x'+'ef'.repeat(32),fundingCoinId:'0x'+'cc'.repeat(32),
  fundingScript:'RETURN TRUE',programId:'eltoo-payment',programVersion:1,fundingAddress:'0x'+'dd'.repeat(32),
  tokenId:'0x00',tokenScale:0,totalValue:1000n,
  parties:[{partyId:'alice',publicKeyDigest:PKD_A,addressIndex:0},{partyId:'bob',publicKeyDigest:PKD_B,addressIndex:1}],
  balances:{alice:600n,bob:400n},pendingHTLCs:[],currentSequence:5,latestState:null,stateLog:[],status:'active',channelType:'direct',createdAt:1,updatedAt:1};
(async()=>{
  const a={signer:signer(PKD_A),wotsLease:lease()};
  const q=await quiesceChannel(ch,a);
  // Alice's genuine, signed proposal (captured off the wire by a third party).
  const proposal=await proposeSpliceIn(q,'0x'+'11'.repeat(32),500n,a,undefined,'Mx'+'dd'.repeat(20));
  const bobLease=lease();
  const channels=new Map([[ch.channelId,ch]]);
  const splice=createSpliceCoordination({channels,leaseProvider:{signer:signer(PKD_B),wotsLease:bobLease},verifySignature:mockVerify,
    finalizeOptions:{broadcast:async()=>({txpowid:'0x'+'77'.repeat(32)})},
    proofProvider:()=>({coinProofs:[new Uint8Array([1])],scriptProofs:[new Uint8Array([2])]})});
  const store=createOmniaCoordination({}).store;
  _resetChannelWatermarks();
  // ctx.peer/frm is a THIRD PARTY, not the channel counterparty.
  const ctx={peer:{pubkey:'0x'+'ee'.repeat(32)},from:'0x'+'ee'.repeat(32),
    message:{type:'SPLICE_PROPOSAL',channelId:proposal.channelId,correlationId:proposal.spliceId,nonce:1,payload:proposal},
    correlationId:proposal.spliceId,store,policy:{autoAccept:true,ttlMs:60000},sent:[],send:async(t,p)=>{ctx.sent.push(t);},sendTo:async()=>{}};
  try{ await splice.handlers.SPLICE_PROPOSAL(ctx);
    console.log('accepted from a non-party peer; messages sent:',ctx.sent.join(','));
    console.log('channel status now =',channels.get(ch.channelId).status);
  }catch(e){ console.log('rejected:',e.message); }
})();
