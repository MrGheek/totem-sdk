const { sha3_256 } = require('@totemsdk/core');
const { createOmniaCoordination, _resetChannelWatermarks } = require('@totemsdk/omnia');
const { createSpliceCoordination, quiesceChannel, proposeSpliceIn } = require('@totemsdk/omnia-splice');
const PKD_A='0x'+'aa'.repeat(32), PKD_B='0x'+'bb'.repeat(32);
function mockVerify(sig,digest,pkd){const e=sha3_256(new Uint8Array([...Buffer.from(pkd.slice(2),'hex'),...digest]));return e.length===sig.length&&e.every((b,i)=>b===sig[i]);}
function signer(pkd){return {publicKeyDigest:pkd, async sign(p){return sha3_256(new Uint8Array([...Buffer.from(pkd.slice(2),'hex'),...p]));}};}
function lease(){let c=0; return {reserveKeyUse:async()=>({reservationId:'r'+(++c),indices:{l1:c,l2:0,addressIndex:0},expiresAt:Date.now()+3600000}),commitKeyUse:async()=>{},burnReservation:async()=>{},getLocalWatermark:async(t)=>({treeId:t,addressCursor:0,l1Cursor:0,l2Cursor:0,unavailableCount:0,capacity:4096}),publishWatermark:async()=>{},syncLeaseJournal:async()=>({synced:true,conflicts:[]}),verifyLeaseCertificate:async()=>true};}
function mkCh(){return {channelId:'0x'+'ab'.repeat(32),fundingTxId:'0x'+'ef'.repeat(32),fundingCoinId:'0x'+'cc'.repeat(32),
  fundingScript:'RETURN TRUE',programId:'eltoo-payment',programVersion:1,fundingAddress:'0x'+'dd'.repeat(32),
  tokenId:'0x00',tokenScale:0,totalValue:1000n,
  parties:[{partyId:'alice',publicKeyDigest:PKD_A,addressIndex:0},{partyId:'bob',publicKeyDigest:PKD_B,addressIndex:1}],
  balances:{alice:600n,bob:400n},pendingHTLCs:[],currentSequence:5,latestState:null,stateLog:[],status:'active',channelType:'direct',createdAt:1,updatedAt:1};}
(async()=>{
  // Proposer works from its own pre-payment view: alice 600 / bob 400 at sequence 5.
  const own=mkCh();
  const a={signer:signer(PKD_A),wotsLease:lease()};
  const q=await quiesceChannel(own,a);
  const proposal=await proposeSpliceIn(q,'0x'+'11'.repeat(32),500n,a,{alice:900n,bob:600n},'Mx'+'dd'.repeat(20));
  // Acceptor store: the channel has already advanced to sequence 6 with a payment
  // to bob (600 -> 700) that the acceptor co-signed.
  const fresh={...mkCh(), currentSequence:6, balances:{alice:500n,bob:500n}};
  const channels=new Map([[fresh.channelId,fresh]]);
  const splice=createSpliceCoordination({channels,leaseProvider:{signer:signer(PKD_B),wotsLease:lease()},verifySignature:mockVerify,
    finalizeOptions:{broadcast:async()=>({txpowid:'0x'+'77'.repeat(32)})},
    proofProvider:()=>({coinProofs:[new Uint8Array([1])],scriptProofs:[new Uint8Array([2])]}),
    approval:async()=>{ /* user prompt ~seconds; meanwhile a payment lands */
      channels.set(fresh.channelId,{...fresh,currentSequence:7,balances:{alice:400n,bob:600n}}); return true; }});
  const store=createOmniaCoordination({}).store;
  const ctx={peer:{pubkey:'A'},from:'A',message:{type:'SPLICE_PROPOSAL',channelId:proposal.channelId,correlationId:proposal.spliceId,nonce:1,payload:proposal},
    correlationId:proposal.spliceId,store,policy:{autoAccept:false,ttlMs:60000},send:async()=>{},sendTo:async()=>{}};
  try{ await splice.handlers.SPLICE_PROPOSAL(ctx); }catch(e){ console.log('proposal rejected:',e.message.split('\n')[0]); }
  const now=channels.get(fresh.channelId);
  console.log('store after handler: status=',now.status,'sequence=',now.currentSequence,'balances=',String(now.balances.alice)+'/'+String(now.balances.bob));
})();
