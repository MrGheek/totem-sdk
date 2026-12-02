const { sha3_256 } = require('@totemsdk/core');
const { createWalletCoordination } = require('@totemsdk/omnia-relay');
const { acceptSplice } = require('@totemsdk/omnia-splice');
const { createOmniaCoordination, _resetChannelWatermarks } = require('@totemsdk/omnia');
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
  const channels=new Map([[ch.channelId,ch]]);
  const store=createOmniaCoordination({}).store;
  // Default wallet composition: no broadcaster configured at all.
  const wc=createWalletCoordination({channels,factories:new Map(),signer:signer(PKD_A),leaseProvider:lease(),store,verifySignature:mockVerify,policy:{autoAccept:true}});
  const peer={pubkey:'B',sendMessage:async()=>{},onMessage:()=>()=>{},disconnect(){},onReconnecting:()=>()=>{},onReconnected:()=>()=>{}};
  const coordination=createOmniaCoordination({store,policy:{autoAccept:true},handlers:wc.splice.handlers});
  const proposal=await wc.splice.propose(peer,coordination,ch,{type:'in',additionalCoinId:'0x'+'11'.repeat(32),additionalAmount:500n,additionalCoinAddress:'Mx'+'dd'.repeat(20)});
  const bob={signer:signer(PKD_B),wotsLease:lease()};
  const acc=await acceptSplice(channels.get(ch.channelId),proposal,bob,{verifySignature:mockVerify});
  const ctx={peer,from:'B',message:{type:'SPLICE_ACCEPT',channelId:ch.channelId,correlationId:proposal.spliceId,nonce:2,payload:acc},
    correlationId:proposal.spliceId,store,policy:{autoAccept:true,ttlMs:60000},send:async()=>{},sendTo:async()=>{}};
  try{ await wc.splice.handlers.SPLICE_ACCEPT(ctx); console.log('handleAccept returned (no throw)'); }
  catch(e){ console.log('handleAccept threw:',e.message); }
  const now=channels.get(ch.channelId);
  console.log('channel now: status=',now.status,'published=',now.splicePublished,'fundingCoinId=',String(now.fundingCoinId).slice(0,10),'totalValue=',String(now.totalValue));
})();
