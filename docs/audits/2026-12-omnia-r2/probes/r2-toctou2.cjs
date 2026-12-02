const { sha3_256 } = require('@totemsdk/core');
const { createOmniaCoordination, updateState, _resetChannelWatermarks } = require('@totemsdk/omnia');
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
  const a={signer:signer(PKD_A),wotsLease:lease()};
  const q=await quiesceChannel(mkCh(),a);
  const proposal=await proposeSpliceIn(q,'0x'+'11'.repeat(32),500n,a,{alice:900n,bob:600n},'Mx'+'dd'.repeat(20));
  const bobLease=lease();
  const live=mkCh();
  const channels=new Map([[live.channelId,live]]);
  const splice=createSpliceCoordination({channels,leaseProvider:{signer:signer(PKD_B),wotsLease:bobLease},verifySignature:mockVerify,
    finalizeOptions:{broadcast:async()=>({txpowid:'0x'+'77'.repeat(32)})},
    proofProvider:()=>({coinProofs:[new Uint8Array([1])],scriptProofs:[new Uint8Array([2])]}),
    approval:async()=>{
      // A payment lands while the operator is looking at the approval prompt.
      const out=await updateState(channels.get(live.channelId),{newBalances:{alice:500n,bob:500n}},bobLease,signer(PKD_B));
      channels.set(live.channelId,out.channel);
      return true;
    }});
  _resetChannelWatermarks.call?.(null);
  // keep the setup quiesce out of the acceptor channel's watermark
  const store=createOmniaCoordination({}).store;
  const ctx={peer:{pubkey:'A'},from:'A',message:{type:'SPLICE_PROPOSAL',channelId:proposal.channelId,correlationId:proposal.spliceId,nonce:1,payload:proposal},
    correlationId:proposal.spliceId,store,policy:{autoAccept:false,ttlMs:60000},send:async()=>{},sendTo:async()=>{}};
  // The acceptor channel id differs from the proposer's setup channel, so no watermark clash.
  try{ await splice.handlers.SPLICE_PROPOSAL(ctx); }catch(e){ console.log('handler error:',e.constructor.name,'-',e.message.split('\n')[0]); }
  const now=channels.get(live.channelId);
  console.log('store after rollback: status=',now.status,'sequence=',now.currentSequence,'alice/bob=',String(now.balances.alice)+'/'+String(now.balances.bob));
  console.log('co-signed payment state (seq 6, 500/500) is gone from the store');
})();
