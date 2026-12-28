import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { secp256k1, schnorr } from '@noble/curves/secp256k1.js';
import { decodeBitcoinTransaction } from '@aibrc/protocol/decoder';
import { initialize,openVault } from './vault.mjs';
import { fakeChain } from './fixtures.mjs';
import { ownerCommand } from './owner-return.mjs';
import { paymentService } from './payments.mjs';
import { instructionOf } from '../chain.mjs';
import { receiver, owner, zero } from '../fixtures.mjs';

// A second Bitcoin implementation serializes the signature preimages.
const bitcoin=createRequire(new URL('../../sign/package.json',import.meta.url))('bitcoinjs-lib');

function setup(t,type='p2wpkh',values) {
  const path=mkdtempSync(join(tmpdir(),'agent-test-'));
  const dir=join(path,'private'),pass=randomBytes(32);
  const pub=initialize(dir,type,pass);
  const vault=openVault(dir,pass);
  t.after(()=>{vault.close();pass.fill(0);rmSync(path,{recursive:true,force:true});});
  const f=fakeChain(vault.agent,values);
  const instance=(reader=f.mock,key=vault)=>paymentService(key,()=>f.policy,reader);
  return {...f,instance,handler:instance(),vault,dir,pub,pass};
}
const dry=pay=>({...pay,action:'preview'});
const reconcile=pay=>({id:pay.id,action:'reconcile'});
const unhex=s=>Buffer.from(s,'hex');

function verifyAll(raw,f,values) {
  const tx=bitcoin.Transaction.fromHex(raw);
  const script=unhex(f.vault.agent.scriptPubKey);
  const ix=instructionOf(decodeBitcoinTransaction(raw));
  assert.equal(ix.operation,'transfer_for');
  assert.equal(ix.authInputIndex,0);
  assert.equal(ix.grantId,f.grant.grantId);
  assert.deepEqual(ix.allocations,[{amount:125000000n,receiverOutputIndex:0}]);
  assert.equal(tx.ins.length,values.length);
  assert.equal(tx.outs[0].value,546n);
  assert.equal(Buffer.from(tx.outs[0].script).toString('hex'),receiver.scriptPubKey);
  assert.equal(tx.outs[1].value,0n);
  assert.equal(tx.outs.length,3);
  assert.equal(Buffer.from(tx.outs[2].script).toString('hex'),f.vault.agent.scriptPubKey);
  const btcTotal=values.reduce((a,b)=>a+b);
  assert.equal(tx.outs.reduce((n,v)=>n+v.value,0n)+BigInt(f.receipt.feeSats),BigInt(btcTotal));
  for (const [i,vin] of tx.ins.entries()) {
    if(f.vault.type==='p2tr'){
      assert.equal(vin.witness.length,1);
      const msg=tx.hashForWitnessV1(i,values.map(()=>script),values.map(BigInt),0);
      assert.equal(schnorr.verify(vin.witness[0],msg,script.subarray(2)),true);
    } else {
      assert.equal(vin.witness.length,2);
      const [der,pub]=vin.witness;
      assert.equal(der.at(-1),1);
      assert.equal(Buffer.from(bitcoin.crypto.hash160(pub)).toString('hex'),script.subarray(2).toString('hex'));
      const code=bitcoin.payments.p2pkh({pubkey:pub}).output;
      const msg=tx.hashForWitnessV0(i,code,BigInt(values[i]),1);
      assert.equal(secp256k1.verify(der.slice(0,-1),msg,pub,{format:'der',prehash:false}),true);
    }
  }
  assert.equal(tx.getId(),f.receipt.txid);
}

for(const type of ['p2wpkh','p2tr'])test(type+' generation, independent signature verification, receipt and retry',async t=>{
  const f=setup(t,type,[4500,5000]);
  assert.deepEqual(Object.keys(f.pub),['network','type','address']);
  assert.equal(f.pub.address,f.vault.agent.address);
  assert.equal(statSync(join(f.dir,'agent.sqlite')).mode&0o777,0o600);
  assert.equal(readFileSync(join(f.dir,'agent.sqlite')).includes(f.pass),false);
  const msg={...f.pay,utxos:f.policy.feeOutpoints};
  const preview=await f.handler(dry(msg));
  assert.equal(preview.status,'PREVIEW');assert.equal(f.posts.length,0);
  const answer=await f.handler(msg);
  assert.equal(answer.status,'SUBMITTED');
  assert.equal(answer.txid,preview.receipt.txid);
  assert.equal(f.posts.length,1);
  assert(!JSON.stringify(answer).includes(f.posts[0]));
  f.receipt=answer.receipt;
  verifyAll(f.posts[0],f,[4500,5000]);
  assert.deepEqual(await f.handler(msg),{...answer,source:'LOCAL_JOURNAL'});
  await assert.rejects(f.handler({...msg,amount:'2'}),/REQUEST_ID_ALREADY_BOUND/);
  await assert.rejects(f.handler({...msg,id:'other'}),/PREVIOUS_PAYMENT_UNRESOLVED/);
  f.confirm(f.posts[0]);
  const done=await f.handler(reconcile(msg));
  assert.equal(done.status,'APPLIED');
  assert.equal(done.settled.actualSpent,'125000000');
  assert.equal(f.posts.length,1);
});

test('the signing identity cannot be replaced by reinitialization or an incorrect unlock',async t=>{
  const f=setup(t);
  assert.throws(()=>initialize(f.dir,'p2tr',f.pass));
  assert.throws(()=>openVault(f.dir,randomBytes(32)));
  const reopen=openVault(f.dir,f.pass);
  try {assert.equal(reopen.agent.address,f.pub.address);}finally{reopen.close();}
});

test('reject changes of grant, asset, payment, signer and fee scope',async t=>{
  const f=setup(t);
  const cases=[
    [{grantId:zero},/GRANT_NOT_APPROVED/],[{amount:'1e-8'},/INVALID_TOKEN_AMOUNT/],
    [{amount:'0.000000001'},/INVALID_TOKEN_AMOUNT/],[{amount:'0'},/INVALID_TOKEN_AMOUNT/],
    [{amount:'20.00000001'},/LOCAL_AMOUNT_LIMIT/],[{to:owner.address},/RECIPIENT_NOT_APPROVED/],
    [{feeRate:'31'},/LOCAL_RATE_LIMIT/],[{btcApi:'https://other.invalid'},/UNEXPECTED_FIELD/],
    [{utxos:[zero+':0']},/UNAPPROVED/],[{utxos:[f.funding+':0',f.funding+':0']},/DUPLICATE/],
    [{id:undefined},/REQUEST_ID_REQUIRED/]
  ];
  for(const [patch,error] of cases)await assert.rejects(f.handler({...f.pay,...patch}),error);
  for (const [change,error] of [
    [{agent:owner.address},/KEY_ADDRESS_MISMATCH/],[{owner:receiver.address},/GRANT_NOT_FOUND/],
    [{assetId:zero},/GRANT_NOT_FOUND/],[{maxFeeSats:20},/LOCAL_FEE_LIMIT/],
    [{indexer:'https://other.invalid'},/INVALID_API_URL/]
  ]) {
    const saved={...f.policy};
    Object.assign(f.policy,change);
    await assert.rejects(f.handler(f.pay),error);
    for(const key of Object.keys(change))delete f.policy[key];
    Object.assign(f.policy,saved);
  }
  assert.equal(f.posts.length,0);
});

test('incorrect grant origin, expiry, owner balance or stale index never signs',async t=>{
  const f=setup(t);
  let calls=0;f.vault.sign=()=>{calls++;throw Error('unexpected')};
  f.grant.ownerBalance='0';f.grant.nextBlockLimit='0';
  await assert.rejects(f.handler(f.pay),/ALLOWANCE_OR_BALANCE_TOO_LOW/);
  Object.assign(f.grant,{ownerBalance:'4400000000',nextBlockLimit:'4400000000'});
  f.context.status='HALTED';await assert.rejects(f.handler(f.pay),/NOT_AT_SAME_TIP/);
  f.context.status='READY';
  f.grant.expiry++;await assert.rejects(f.handler(f.pay),/GRANT_ORIGIN_MISMATCH/);
  f.grant.expiry--;
  f.setTip(f.grant.expiry);f.grant.nextBlockLimit='0';
  await assert.rejects(f.handler(f.pay),/GRANT_OUTSIDE_WINDOW/);
  f.setTip(f.grant.expiry+1);f.grant.status='EXPIRED';
  await assert.rejects(f.handler(f.pay),/GRANT_INACTIVE/);
  assert.equal(calls,0);assert.equal(f.posts.length,0);
});

test('spent inputs, protected small coins, stale grants and changed rules block dispatch',async t=>{
  const f=setup(t,'p2tr',[950,11000]);
  const before=await f.handler(dry(f.pay));
  assert.deepEqual(before.receipt.inputs.map(v=>v.vout),[1]);
  const review={...dry(f.pay),utxos:f.policy.feeOutpoints};
  assert.deepEqual((await f.handler(review)).receipt.inputs.map(v=>v.vout),[0,1]);
  f.put('/tx/'+f.funding+'/outspend/1',{spent:true});
  await assert.rejects(f.handler(f.pay),/FEE_INPUT_NOT_UNSPENT/);
  f.put('/tx/'+f.funding+'/outspend/1',{spent:false});
  f.put('/tx/'+f.funding+'/status',{confirmed:false});
  await assert.rejects(f.handler(f.pay),/FEE_INPUT_NOT_CONFIRMED/);
  f.policy.feeOutpoints=[f.origin+':0'];
  await assert.rejects(f.handler(f.pay),/FEE_INPUT_ACCOUNT_MISMATCH/);
  f.context.agentKeyRulesSha256=zero;
  await assert.rejects(f.handler(f.pay),/INDEXER_NOT_AT_SAME_TIP/);
  assert.equal(f.posts.length,0);
});

test('the second grant read and local policy must still agree just before signing',async t=>{
  const f=setup(t);
  let reads=0;
  const changing=f.instance(async(url,o)=>{
    if(url.includes('/agent-grants/') && ++reads===2) f.grant.remaining='9000000000';
    return f.mock(url,o);
  });
  await assert.rejects(changing(f.pay),/GRANT_CHANGED/);
  const changed=f.instance(async(url,o)=>{
    if(url.includes('/outspend/')) f.policy.recipients=[owner.address];
    return f.mock(url,o);
  });
  await assert.rejects(changed(f.pay),/POLICY_CHANGED/);
  assert.equal(f.posts.length,0);
});

test('two readers of the same vault cannot sign twice, including a lost relay response',async t=>{
  const f=setup(t);
  const reached=Promise.withResolvers(),release=Promise.withResolvers();
  const delayed=f.instance(async(url,options)=>{
    const r=await f.mock(url,options);
    if(options.method==='POST') {reached.resolve();await release.promise;throw Error('dropped response');}
    return r;
  });
  const pending=delayed(f.pay);
  await reached.promise;
  const second=openVault(f.dir,f.pass);
  try {
    const other=f.instance(f.mock,second);
    await assert.rejects(delayed(f.pay),/BUSY_RETRY_SAME_REQUEST/);
    assert.equal((await other(f.pay)).status,'BROADCAST_UNKNOWN');
    await assert.rejects(other({...f.pay,id:'next'}),/PREVIOUS_PAYMENT_UNRESOLVED/);
  } finally {release.resolve();second.close();}
  const original=await pending;
  assert.equal(original.status,'BROADCAST_UNKNOWN');
  assert.equal(original.txid,decodeBitcoinTransaction(f.posts[0]).txidDisplayBytes);
  assert.equal((await f.handler(reconcile(f.pay))).status,'UNRESOLVED');
  f.confirm(f.posts[0],false);
  const resolved=await f.handler(reconcile(f.pay));
  assert.equal(resolved.status,'NO_OP');
  assert.equal(resolved.settled.actualSpent,'0');
  assert.equal(f.posts.length,1);
});

test('same id in a pre-sign race, across independent signing processes, sends only once',async t=>{
  const f=setup(t),other=openVault(f.dir,f.pass);
  try {
    const [a,b]=await Promise.all([f.handler(f.pay),f.instance(f.mock,other)(f.pay)]);
    assert.equal(a.txid,b.txid);
    assert.equal(f.posts.length,1);
    assert.equal(other.db.prepare('SELECT COUNT(*) AS n FROM orders').get().n,1);
  } finally {other.close();}
});

test('unexpected relay acknowledgements cannot settle a payment and never cause automatic failover',async t=>{
  const f=setup(t);
  const call=f.instance(async(url,opts)=>{
    const r=await f.mock(url,opts);
    return opts.method==='POST'?new Response(zero):r;
  });
  const x=await call(f.pay);
  assert.equal(x.status,'BROADCAST_UNKNOWN');
  assert.notEqual(x.txid,zero);
  const tx=f.confirm(f.posts[0]);
  tx.result.allocations[0].amount='1';
  const y=await call(reconcile(f.pay));
  assert.equal(y.status,'UNRESOLVED');
  assert.equal(y.txid,x.txid);
  assert.equal((await call(f.pay)).status,'BROADCAST_UNKNOWN');
  assert.equal(f.posts.length,1);
});

test('a new payment may use only confirmed change when opted in, and a reorg stops it',async t=>{
  const f=setup(t);
  const first=await f.handler(f.pay);
  f.confirm(f.posts[0]);
  await f.handler(reconcile(f.pay));
  const next={...f.pay,id:'new-id'};
  await assert.rejects(f.handler(next),/INSUFFICIENT_APPROVED_BTC/);
  f.policy.reuseChange=true;
  const draft=await f.handler(dry(next));
  assert.equal(draft.receipt.inputs[0].txid,first.txid);
  assert.equal(draft.receipt.inputs[0].vout,2);
  const h=f.context.canonicalTip.height;
  f.put('/block-height/'+h,zero);
  f.setTip(h+1,'65'.repeat(32));
  await assert.rejects(f.handler(next),/REORG_REVIEW_REQUIRED/);
  assert.equal(f.posts.length,1);
});

test('failed signing cannot post or reserve a fee output',async t=>{
  const f=setup(t);
  const handler=f.instance(f.mock,{...f.vault,sign(){throw Error('local failure')}});
  await assert.rejects(handler(f.pay),/local failure/);
  assert.equal(f.posts.length,0);
  assert.equal(f.vault.db.prepare('SELECT COUNT(*) AS n FROM used').get().n,0);
  assert.equal(f.vault.db.prepare('SELECT COUNT(*) AS n FROM orders').get().n,0);
  assert.equal((await f.handler(f.pay)).status,'SUBMITTED');
});

test('payment amounts stay exact and BTC inputs balance across 128 deterministic fee and change cases',async t=>{
  const {policy,request}=await import('./policy.mjs');
  const {plan}=await import('./transaction.mjs');
  const f=setup(t), p=policy(f.policy,f.vault.agent);
  let seed=20261228, noChange=0, withChange=0;
  for(let n=0;n<128;n++) {
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    const atomic=seed%100000000+1;
    const amount=atomic===100000000?'1':'0.'+String(atomic).padStart(8,'0');
    const order=request({...f.pay,amount,feeRate:String(n%6+1)}).payment;
    const value= n%3===0 ? 546+200*order.feeRate+50 : 3000+seed%18000;
    const draft=plan(p,order,[{value,txid:f.funding,vout:0,sequence:0xffffffff,scriptPubKeyHex:p.agent.scriptPubKey}]);
    const raw=decodeBitcoinTransaction(draft.unsigned);
    assert.equal(instructionOf(raw).allocations[0].amount,BigInt(atomic));
    assert.equal(raw.outputs.reduce((s,o)=>s+o.valueSats,0n)+BigInt(draft.fee),BigInt(value));
    if(raw.outputs.length===3) {
      withChange++;
      assert(raw.outputs[2].valueSats>=546n);
      assert.equal(raw.outputs[2].scriptPubKeyHex,p.agent.scriptPubKey);
    } else noChange++;
    assert(draft.fee>=order.feeRate*draft.maxVsize&&draft.fee<=p.maxFeeSats);
  }
  assert(noChange>0 && withChange>0);
});

test('bad raw outputs and mismatched draft never reach the signing function',async t=>{
  const {policy,request}=await import('./policy.mjs');
  const {plan,signChecked}=await import('./transaction.mjs');
  const f=setup(t), p=policy(f.policy,f.vault.agent), order=request(f.pay).payment;
  const draft=plan(p,order,[{value:10000,txid:f.funding,vout:0,sequence:0xffffffff,scriptPubKeyHex:p.agent.scriptPubKey}]);
  let count=0;
  const vault={...f.vault,sign(){count++;}};
  for (const change of [d=>d.outputs[0].value++,d=>d.outputs[2].scriptPubKeyHex=owner.scriptPubKey,
    d=>d.txid=zero,d=>d.inputs[0].vout++,d=>d.fee++,d=>d.unsigned='00']) {
    const copy=structuredClone(draft);change(copy);
    assert.throws(()=>signChecked(vault,p,order,copy));
  }
  assert.equal(count,0);
});

for(const status of [429,503,302]) test('relay '+status+' does not release inputs or trigger a second POST',async t=>{
    const f=setup(t,'p2wpkh',[8000,9000]);
    const coin=f.policy.feeOutpoints[0];
    const payment={...f.pay,id:'test-'+status,utxos:[coin]};
    const call=f.instance(async(url,o)=>{
      const r=await f.mock(url,o);
      return o.method==='POST'?new Response('provider-private-text',{status}):r;
    });
    const r=await call(payment);
    assert.equal(r.status,'BROADCAST_UNKNOWN');
    assert(!JSON.stringify(r).includes('provider-private-text'));
    assert.equal((await call(payment)).txid,r.txid);
    assert.equal((await call(reconcile(payment))).status,'UNRESOLVED');
    await assert.rejects(call({...payment,id:'other'}),/PREVIOUS_PAYMENT_UNRESOLVED/);
    assert.equal(f.posts.length,1);
});

for(const status of [429,503,302]) test('only an explicit retry can relay identical bytes after '+status,async t=>{
  const f=setup(t);
  const fail=f.instance(async(u,o)=>{
    const response=await f.mock(u,o);
    return o.method==='POST'?new Response('rejected',{status}):response;
  });
  const first=await fail(f.pay);
  assert.equal(first.status,'BROADCAST_UNKNOWN');
  const retry={...reconcile(f.pay),rebroadcast:true};
  const reopened=openVault(f.dir,f.pass);
  try {
    reopened.sign=()=>assert.fail('must not re-sign');
    const handler=f.instance(f.mock,reopened);
    const second=await handler(retry);
    assert.equal(second.status,'SUBMITTED');
    assert.equal(second.txid,first.txid);
    assert.equal(f.posts.length,2);
    assert(f.posts[0]===f.posts[1]);
    assert(!JSON.stringify(second).includes(f.posts[0]));
    f.put('/tx/'+first.txid+'/status',{confirmed:false});
    f.put('/tx/'+first.txid+'/hex',f.posts[0]);
    assert.equal((await handler(retry)).status,'UNCONFIRMED');
    assert.equal(f.posts.length,2);
    f.confirm(f.posts[0]);
    assert.equal((await handler(retry)).status,'APPLIED');
    assert.equal(f.posts.length,2);
  } finally {reopened.close();}
});

test('a confirmed original re-included at another position takes the new protocol result',async t=>{
  const f=setup(t);
  const result=await f.handler(f.pay);
  f.confirm(f.posts[0]);
  const initial=await f.handler(reconcile(f.pay));
  assert.equal(initial.status,'APPLIED');
  f.put('/block-height/'+initial.confirmedHeight,zero);
  f.confirm(f.posts[0],false);
  const latest=await f.handler(reconcile(f.pay));
  assert.equal(latest.status,'NO_OP');
  assert.equal(latest.confirmedHeight,initial.confirmedHeight+1);
  assert.equal(latest.txid,result.txid);
  assert.equal(f.posts.length,1);
  f.policy.reuseChange=true;
  assert.equal((await f.handler(dry(f.pay))).status,'PREVIEW');
});


function localView(f,blockHash=f.context.canonicalTip.hash) {
  return () => ({
    status:()=>({status:'READY',network:'mainnet',runtimeIdentity:{activationRecordSha256:f.context.activationRecordSha256},
      canonicalTip:f.context.canonicalTip,lastVerifiedHeight:f.context.canonicalTip.height}),
    stateAt:h=>({height:h,blockHash}),
    close(){}
  });
}

function ownerArgs(f,overrides={}) {
  return {'request-id':'owner-recovery','confirm-owner':owner.address,'fee-rate':'3',
    utxo:[f.policy.feeOutpoints[0]],...overrides};
}

test('only an unlocked owner can return approved BTC, and a shared input needs canonical evidence',async t=>{
  const f=setup(t,'p2tr',[6000,9000]);
  const original=await f.handler(f.pay);
  const raw=f.posts[0];
  const args=ownerArgs(f,{'resolve-request':f.pay.id});
  const send=(opts)=>ownerCommand(f.vault,()=>f.policy,'return-btc',opts,f.mock);
  const check=(open)=>ownerCommand(f.vault,()=>f.policy,'return-check',open?{...args,config:'fixture'}:args,f.mock,open);
  await assert.rejects(f.handler({action:'return-btc',id:'owner'}),/INVALID_ACTION/);
  await assert.rejects(send({...args,'confirm-owner':receiver.address}),/CONFIRM_POLICY_OWNER/);
  await assert.rejects(send({...args,utxo:[f.policy.feeOutpoints[1]]}),/MUST_SPEND_PENDING/);
  await assert.rejects(send(ownerArgs(f)),/NAME_PENDING/);
  await assert.rejects(send({...args,'fee-rate':'31'}),/RETURN_FEE_RATE/);
  const preview=await send(args);
  assert.equal(preview.status,'RETURN_PREVIEW');
  assert.equal(f.posts.length,1);
  const back=await send({...args,broadcast:true});
  assert.equal(back.txid,preview.receipt.txid);
  assert.notEqual(back.txid,original.txid);
  assert.equal(f.posts.length,2);
  const btc=bitcoin.Transaction.fromHex(f.posts[1]);
  assert.equal(btc.outs.length,1);
  assert.equal(Buffer.from(btc.outs[0].script).toString('hex'),owner.scriptPubKey);
  assert.equal(btc.outs[0].value+BigInt(back.receipt.feeSats),6000n);
  assert.equal(decodeBitcoinTransaction(f.posts[1]).protocol.recognizedMarkerCount,0);
  assert.equal(Buffer.from(btc.ins[0].hash).reverse().toString('hex'),f.funding);
  assert.equal(btc.ins[0].index,0);
  const prev=unhex(f.vault.agent.scriptPubKey);
  assert(schnorr.verify(btc.ins[0].witness[0],btc.hashForWitnessV1(0,[prev],[6000n],0),prev.subarray(2)));
  assert.equal((await send({...args,broadcast:true})).source,'LOCAL_JOURNAL');
  assert.equal((await check()).status,'RETURN_UNRESOLVED');
  assert.equal((await f.handler({...reconcile(f.pay),rebroadcast:true})).status,'UNRESOLVED');
  assert.equal(f.posts.length,2);
  await assert.rejects(f.handler(dry(f.pay)),/PREVIOUS_PAYMENT_UNRESOLVED/);
  f.confirm(f.posts[1],false);
  await assert.rejects(check(),/LOCAL_INDEX_CONFIG_REQUIRED/);
  await assert.rejects(check(localView(f,zero)),/RETURN_BLOCK_UNVERIFIED/);
  await assert.rejects(f.handler(dry(f.pay)),/PREVIOUS_PAYMENT_UNRESOLVED/);
  const recovered=await check(localView(f));
  assert.equal(recovered.status,'RETURN_CONFIRMED');
  assert.equal((await f.handler(f.pay)).status,'RETURN_CONFIRMED');
  const next=await f.handler(dry(f.pay));
  assert.equal(next.receipt.inputs[0].vout,1);
  assert.equal(f.posts[0],raw);
});

test('a confirmed return of a different coin does not close the original request',async t=>{
  const f=setup(t,'p2wpkh',[8000,10000]);
  await f.handler(f.pay);
  const args=ownerArgs(f,{broadcast:true,utxo:[f.policy.feeOutpoints[1]]});
  await ownerCommand(f.vault,()=>f.policy,'return-btc',args,f.mock);
  f.confirm(f.posts[1],false);
  await ownerCommand(f.vault,()=>f.policy,'return-check',{...args,config:'fixture'},f.mock,localView(f));
  await assert.rejects(f.handler({...f.pay,id:'different'}),/PREVIOUS_PAYMENT_UNRESOLVED/);
  assert.equal((await f.handler(f.pay)).status,'SUBMITTED');
});

test('owner retry sends the exact return, and a confirmed original wins a race',async t=>{
  const f=setup(t,'p2wpkh');
  await f.handler(f.pay);
  const args=ownerArgs(f,{broadcast:true,'resolve-request':f.pay.id});
  await ownerCommand(f.vault,()=>f.policy,'return-btc',args,f.mock);
  const probe=()=>ownerCommand(f.vault,()=>f.policy,'return-check',{...args,rebroadcast:true},f.mock);
  await probe();
  assert(f.posts[1]===f.posts[2]);
  f.confirm(f.posts[0]);
  assert.equal((await f.handler(reconcile(f.pay))).status,'APPLIED');
  await probe();
  assert.equal(f.posts.length,3);
  assert.equal((await f.handler(f.pay)).status,'APPLIED');
});

test('an expired grant and a changed policy both deny a retry, but cannot redirect owner recovery',async t=>{
  const f=setup(t);
  await f.handler(f.pay);
  const retry=()=>f.handler({...reconcile(f.pay),rebroadcast:true});
  f.policy.recipients=[owner.address];
  assert.equal((await retry()).status,'UNRESOLVED');
  f.policy.recipients=[receiver.address];
  f.setTip(f.grant.expiry);
  f.grant.nextBlockLimit='0';
  assert.equal((await retry()).status,'UNRESOLVED');
  assert.equal(f.posts.length,1);
  f.policy.owner=receiver.address;
  await assert.rejects(ownerCommand(f.vault,()=>f.policy,'return-btc',
    ownerArgs(f,{'confirm-owner':receiver.address,broadcast:true,'resolve-request':f.pay.id}),f.mock),/OWNER_ADDRESS_MISMATCH/);
  assert.equal(f.posts.length,1);
});

test('partial visibility, rate limits, a spent outpoint or damaged ciphertext never trigger a new submission',async t=>{
  const f=setup(t);
  const {txid}=await f.handler(f.pay);
  const retry={...reconcile(f.pay),rebroadcast:true};
  for(const code of [200,429,503,302]){
    const call=f.instance((url,o)=>url.endsWith('/status')?Promise.resolve(new Response('unknown',{status:code})):f.mock(url,o));
    assert.equal((await call(retry)).status,'UNRESOLVED');
  }
  f.put('/tx/'+f.funding+'/outspend/0',{spent:true});
  assert.equal((await f.handler(retry)).status,'UNRESOLVED');
  f.put('/tx/'+f.funding+'/outspend/0',{spent:false});
  const material=f.vault.db.prepare('SELECT sealed FROM signed_records WHERE txid=?').get(txid).sealed;
  assert(!Buffer.from(material).includes(Buffer.from(f.posts[0],'hex')));
  material[material.length-1]^=1;
  f.vault.db.prepare('UPDATE signed_records SET sealed=? WHERE txid=?').run(material,txid);
  assert.equal((await f.handler(retry)).status,'UNRESOLVED');
  assert.equal(f.posts.length,1);
});

test('storage failure rolls back both the signed record and every input reservation before POST',async t=>{
  const f=setup(t);
  const failing=f.instance(f.mock,{...f.vault,save(){throw Error('write failed')}});
  await assert.rejects(failing(f.pay),/write failed/);
  assert.equal(f.posts.length,0);
  for(const table of ['orders','signed_records','used'])
    assert.equal(f.vault.db.prepare('SELECT COUNT(*) AS n FROM '+table).get().n,0);
  assert.equal((await f.handler(f.pay)).status,'SUBMITTED');
});

test('legacy vault opens without inventing old bytes and an original confirmation can still settle',async t=>{
  const f=setup(t);
  await f.handler(f.pay);
  f.vault.db.exec('DROP TABLE signed_records; DROP TABLE owner_returns; DROP TABLE owner_binding; DROP TABLE return_coins;');
  const old=openVault(f.dir,f.pass);
  try {
    old.sign=()=>assert.fail('legacy payments are never regenerated');
    const check=f.instance(f.mock,old);
    const answer=await check({...reconcile(f.pay),rebroadcast:true});
    assert.equal(answer.status,'UNRESOLVED');
    assert.equal(f.posts.length,1);
    f.confirm(f.posts[0]);
    assert.equal((await check(reconcile(f.pay))).status,'APPLIED');
  } finally {old.close();}
});

test('a displaced missing payment stays held and reuses the same bytes if it was dropped',async t=>{
  const f=setup(t);
  const sent=await f.handler(f.pay);
  f.confirm(f.posts[0]);
  const first=await f.handler(reconcile(f.pay));
  f.put('/block-height/'+first.confirmedHeight,zero);
  f.setTip(first.confirmedHeight+1,'77'.repeat(32));
  for(const key of ['hex','status']) f.responses.delete('/api/tx/'+sent.txid+'/'+key);
  assert.equal((await f.handler(reconcile(f.pay))).status,'UNRESOLVED');
  assert.equal((await f.handler(f.pay)).status,'REORG_PENDING');
  await assert.rejects(f.handler(dry(f.pay)),/PREVIOUS_PAYMENT_UNRESOLVED/);
  const replay=await f.handler({...reconcile(f.pay),rebroadcast:true});
  assert.equal(replay.rebroadcast,'ACKNOWLEDGED');
  assert(f.posts[0]===f.posts[1]);
  f.confirm(f.posts[1]);
  assert.equal((await f.handler(reconcile(f.pay))).status,'APPLIED');
});
