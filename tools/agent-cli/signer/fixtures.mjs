// Test network with synthetic mainnet-format scripts, fake headers and
// unspendable prevouts. Only random, temporary test keys are used.
import { createHash } from 'node:crypto';
import { decodeBitcoinTransaction } from '@aibrc/protocol/decoder';
import { encodeAgentKeyInstruction, deriveGrantContext, deriveGrantId } from '@aibrc/protocol';
import { serializeTransaction, bytesToHex, opReturnScript } from '../../sign/psbt.js';
import { genesis, network, since, fingerprint, rulesHash } from '../chain.mjs';
import { owner, receiver, assetId, zero } from '../fixtures.mjs';
const digest=x=>createHash('sha256').update(x).digest();
const sha2=x=>digest(digest(x));
const H=since+12;
const output=(person,value)=>({scriptPubKey:person.scriptPubKey,value});
const tx=(inputs,outputs)=>bytesToHex(serializeTransaction({inputs,outputs}));

export function fakeChain(agent, values=[10000]) {
  const responses=new Map(), posts=[], hits=[];
  const put=(path,value)=>responses.set('/api'+path,value);
  const statuses=new Map();
  function add(raw,height) {
    const id=decodeBitcoinTransaction(raw).txidDisplayBytes;
    const header=Buffer.alloc(80);
    sha2(Buffer.concat([Buffer.alloc(32),Buffer.from(id,'hex').reverse()])).copy(header,36);
    const blockHash=sha2(header).reverse().toString('hex');
    const status={confirmed:true,block_height:height,block_hash:blockHash};
    statuses.set(id,status);
    put('/tx/'+id+'/hex',raw);
    put('/tx/'+id+'/status',status);
    put('/block-height/'+height,blockHash);
    put('/block/'+blockHash+'/header',header.toString('hex'));
    put('/tx/'+id+'/merkle-proof',{pos:1,block_height:height,merkle:[zero]});
    return id;
  }
  put('/block-height/0',genesis);
  const parent=add(tx([{txid:'67'.repeat(32),vout:0}],[output(owner,4000)]),H-5);
  const grantBytes=encodeAgentKeyInstruction({network,operation:'delegate',assetId,
    expectedContext:deriveGrantContext(network,owner.account,agent.account,assetId,zero,zero,0n),
    authInputIndex:0,cap:10000000000n,expiry:H+20,agentOutputIndex:1});
  const origin=add(tx([{txid:parent,vout:0,witness:['45'.repeat(64)]}],
    [{scriptPubKey:opReturnScript(grantBytes.toString('hex')),value:0},output(agent,330)]),H);
  const id=deriveGrantId(network,origin,owner.account,assetId);
  const funding=add(tx([{txid:'88'.repeat(32),vout:3}],values.map(v=>output(agent,v))),H-1);
  const approved=values.map((_,i)=>funding+':'+i);
  values.forEach((_,i)=>put('/tx/'+funding+'/outspend/'+i,{spent:false}));
  const context={network:'mainnet',status:'READY',canonicalTip:{height:H+2,hash:'ed'.repeat(32)},
    activationRecordSha256:fingerprint,agentKeyRulesSha256:rulesHash,stateHash:'45'.repeat(32)};
  const setTip=(height,hash='ed'.repeat(32))=>{
    context.canonicalTip={height,hash};
    put('/blocks/tip/height',String(height));put('/block-height/'+height,hash);
  };
  setTip(H+2);
  const grant={grantId:id,assetId,owner:owner.account,txid:origin,height:H,expiry:H+20,cap:'10000000000',
    remaining:'9300000000',ownerBalance:'4400000000',nextBlockLimit:'4400000000',status:'ACTIVE'};
  const list={context,result:{agent:agent.account,grants:[grant],nextCursor:null}};
  responses.set('/agent-grants/'+agent.account,list);
  const policy={agent:agent.address,owner:owner.address,grantId:id,assetId,recipients:[receiver.address],
    feeOutpoints:approved,maxAmount:'20',maxFeeSats:5000,maxFeeRate:30,btcApi:'http://127.0.0.1:12345/api'};
  const pay={action:'broadcast',id:'example-001',amount:'1.25',feeRate:'2',to:receiver.address,grantId:id};
  function confirm(raw,success=true) {
    const pos=context.canonicalTip.height+1;
    const txid=add(raw,pos);
    const blockHash=statuses.get(txid).block_hash;
    setTip(pos,blockHash);
    const before=grant.remaining;
    if(success)grant.remaining=String(BigInt(before)-125000000n);
    const receipt={context,result:{position:{height:pos,blockHash,txIndex:1,txid},
      status:success?'APPLIED':'NO_OP',operation:'transfer_for',grantId:id,assetId,
      effect:success?'SPENT':'NO_OP',remainingBefore:before,remainingAfter:grant.remaining,
      actualSpent:success?'125000000':'0',failureReason:success?null:'INSUFFICIENT_BALANCE',
      allocations:success?[{receiverAccount:receiver.account,amount:'125000000'}]:null}};
    responses.set('/agent-transaction/'+txid,receipt);
    put('/tx/'+txid+'/outspend/2',{spent:false});
    return receipt;
  }
  async function mock(url,opts) {
    const u=new URL(url);
    if(u.hostname!=='127.0.0.1')throw Error('REFUSE_EXTERNAL_REQUEST');
    hits.push([opts.method,u.pathname]);
    if(opts.method==='POST'){
      if(u.pathname!=='/api/tx'||opts.redirect!=='error') throw Error('BAD_DESTINATION');
      posts.push(opts.body);
      return new Response(decodeBitcoinTransaction(opts.body).txidDisplayBytes);
    }
    const response=responses.get(u.pathname);
    if(!response)return new Response('mock missing',{status:404});
    return typeof response==='string'?new Response(response):Response.json(response);
  }
  return {policy,pay,grant,posts,hits,context,confirm,mock,put,funding,origin,responses,setTip,list};
}
