// Synthetic byte fixtures only. Fake witnesses, no keys or spendable coins.
import { createHash } from 'node:crypto';
import { decodeBitcoinTransaction } from '@aibrc/protocol/decoder';
import { deriveGrantId, deriveGrantContext, encodeAgentKeyInstruction, encodeTransfer } from '@aibrc/protocol';
import { serializeTransaction, opReturnScript, bytesToHex } from '../sign/psbt.js';
import { addressOf, addressInfo, genesis, network, since, fingerprint, rulesHash } from './chain.mjs';

const repeat = byte => byte.repeat(32);
export const zero=repeat('00'), assetId=repeat('ab'), H=since+10;
export const a=repeat('11'),b=repeat('22'),c=repeat('33');
export const owner=addressInfo(addressOf('5120'+a)),agent=addressInfo(addressOf('5120'+b));
export const receiver=addressInfo(addressOf('0014'+'44'.repeat(20)));
const hash=b=>createHash('sha256').update(createHash('sha256').update(b).digest()).digest();
const encode=(inputs,outputs,lockTime=0)=>{
  const raw=bytesToHex(serializeTransaction({inputs,outputs,lockTime}));
  return {raw,txid:decodeBitcoinTransaction(raw).txidDisplayBytes};
};
function parent(person,nonce) {
  return encode([{txid:repeat('71'),vout:nonce}], [{scriptPubKey:person.scriptPubKey,value:4000}]);
}
const single = {receiverOutputIndex:1,amount:15n};
export const delegation={operation:'delegate',assetId,agentOutputIndex:1,cap:100n,expiry:H+4,
  expectedContext:deriveGrantContext(network,owner.account,agent.account,assetId,zero,zero,0n)};
export function fixtures() {
  const replies=new Map(),ids=[], events=[];
  const put=(path,value)=>replies.set('/api'+path,value);
  let nonce=0;
  function record(fields,people,to,height,opts={}) {
    const instruction={network,authInputIndex:people.length-1,...fields};
    const payload=fields.operation==='transfer'?encodeTransfer(instruction):encodeAgentKeyInstruction(instruction);
    const scripts=[{scriptPubKey:opReturnScript(payload.toString('hex')),value:0},
      ...to.map(p=>({scriptPubKey:p.scriptPubKey,value:333}))];
    const inputs=people.map(p=>{
      const prev=parent(p,++nonce);
      put('/tx/'+prev.txid+'/hex',prev.raw);
      return {txid:prev.txid,vout:0,witness:p===receiver?['30'.repeat(70)+'01','02'+'22'.repeat(32)]:['aa'.repeat(64)]};
    });
    if (opts.witness) inputs.at(-1).witness=opts.witness;
    const {txid,raw}=encode(inputs,scripts);
    const header=Buffer.alloc(80);
    const sibling=Buffer.alloc(32,59);
    hash(Buffer.concat([sibling,Buffer.from(txid,'hex').reverse()])).copy(header,36);
    const blockHash=hash(header).reverse().toString('hex');
    const status={confirmed:true,block_height:height,block_hash:blockHash};
    put('/tx/'+txid+'/hex',raw);
    put('/tx/'+txid+'/status',status);
    put('/tx/'+txid+'/merkle-proof',{pos:1,block_height:height,merkle:[sibling.toString('hex')]});
    put('/block/'+blockHash+'/header',header.toString('hex'));
    put('/block-height/'+height,blockHash);
    ids.push(txid);
    events.push({txid,status,people:[...people,...to]});
    return txid;
  }
  function histories() {
    for (const p of [agent,owner,receiver]) {
      const rows=events.filter(row=>row.people.includes(p)).map(({txid,status})=>({txid,status})).reverse();
      put('/address/'+p.address,{chain_stats:{tx_count:rows.length}});
      put('/address/'+p.address+'/txs/chain',rows);
    }
  }
  const tip={height:H+6,hash:repeat('99')};
  const setTip=(height,blockHash)=>{
    tip.height=height;tip.hash=blockHash;
    put('/blocks/tip/height',String(height));put('/block-height/'+height,blockHash);
  };
  put('/block-height/0',genesis);
  setTip(H+3,tip.hash);
  const first=record(delegation,[owner,owner],[agent],H);
  const grantId=deriveGrantId(network,first,owner.account,assetId);
  const payment={operation:'transfer_for',grantId,allocations:[single,{receiverOutputIndex:2,amount:12n}]};
  const second=record(payment,[receiver,agent],[receiver,owner],H+1);
  histories();
  put('/address/'+agent.address+'/utxo',[{txid:first,vout:1,value:333,status:events[0].status},
    {txid:repeat('ff'),vout:0,value:555,status:{confirmed:false}}]);
  const context={network:'mainnet',status:'READY',activationRecordSha256:fingerprint,agentKeyRulesSha256:rulesHash,canonicalTip:tip,stateHash:c};
  const g={grantId,txid:first,owner:owner.account,assetId,cap:'100',remaining:'73',ownerBalance:'44',nextBlockLimit:'44',height:H,expiry:H+4,status:'ACTIVE'};
  const listing={agent:agent.account,grants:[g],nextCursor:null};
  replies.set('/agent-grants/'+agent.account,{context,result:listing});
  const result={position:{height:H+1,blockHash:events[1].status.block_hash,txIndex:1,txid:second},
    status:'APPLIED',operation:'transfer_for',assetId,grantId,effect:'SPENT',remainingBefore:'100',remainingAfter:'73',
    actualSpent:'27',failureReason:null,allocations:[{receiverAccount:receiver.account,amount:'15'},{receiverAccount:owner.account,amount:'12'}]};
  replies.set('/agent-transaction/'+second,{context,result});
  const calls=[];
  const fetcher=async(input,opt)=>{
    const u=new URL(input);
    calls.push({host:u.host,path:u.pathname,method:opt.method});
    const v=replies.get(u.pathname+u.search);
    if (v===undefined) return new Response('fixture missing',{status:404});
    return typeof v==='string'?new Response(v):Response.json(v);
  };
  return {replies,put,first,second,grantId,fetcher,calls,histories,payment,record,result,context,listing,setTip};
}
