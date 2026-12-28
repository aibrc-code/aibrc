import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { deriveGrantContext, deriveGroupRevision, deriveGrantId, MAX_U128 } from '@aibrc/protocol';
import { run } from './cli.mjs';
import { addressInfo, addressOf, network } from './chain.mjs';
import { fixtures, agent, owner, receiver, delegation, H, assetId, zero } from './fixtures.mjs';

const index=['--indexer','http://127.0.0.1:8787'];
const status=['status','--agent',agent.address];
const light=['--light','--owner',owner.address];
const verify=txid=>['verify','--txid',txid];

test('public observations alone do not claim credit, even after confirmation', async()=>{
  const f=fixtures();
  const result=await run(verify(f.second),f.fetcher);
  assert.equal(result.settled,'UNKNOWN_WITHOUT_INDEXER');
  assert.equal(result.estimate,undefined);
  const c=result.chain;
  assert.equal(c.txIndex,1);
  assert.equal(c.confirmations,3);
  assert.equal(c.authorization.inputIndex,1);
  assert.equal(c.authorization.address,agent.address);
  assert.equal(c.authorization.sighash,'DEFAULT');
  assert.equal(c.authorization.allInputsSameScript,null);
  assert.equal(c.meetsStructuralChecks,true);
  assert.deepEqual(c.recipients.map(x=>[x.vout,x.sats,x.address,x.amount,x.tokens]),[
    [1,333,receiver.address,'15','0.00000015'],[2,333,owner.address,'12','0.00000012']]);
  assert(f.calls.every(v=>v.method==='GET'&&v.host==='mempool.space'&&!v.path.includes('/address/')));
});

test('grant check, confirmed BTC outputs, light estimate and indexed view stay separate',async()=>{
  const f=fixtures();
  const basic=await run(status,f.fetcher);
  assert.deepEqual(basic.chain.utxos.map(u=>[u.txid,u.vout,u.sats]),[[f.first,1,333]]);
  assert.equal(basic.settled,'UNKNOWN_WITHOUT_INDEXER');
  const grant=(await run(verify(f.first),f.fetcher)).chain;
  assert.equal(grant.authorization.allInputsSameScript,true);
  assert.equal(grant.grantId,f.grantId);
  assert.equal(grant.agent.address,agent.address);
  assert.equal(grant.expiry,H+4);
  const r=await run([...status,...light,...index],f.fetcher);
  assert.equal(r.estimate.status,'ESTIMATE_ONLY');
  assert.equal(r.estimate.assumptions.length,4);
  assert.equal(r.estimate.grants.length,1);
  assert.deepEqual(r.estimate.grants[0],{grantId:f.grantId,txid:f.first,assetId,height:H,expiry:H+4,cap:'100',remaining:'73',status:'ACTIVE'});
  assert.equal(r.settled.grants[0].remaining,'73');
  assert.equal(r.settled.grants[0].ownerBalance,'44');
  assert.equal(r.settled.grants[0].nextBlockLimit,'44');
  assert.equal(r.estimate.grants[0].nextBlockLimit,undefined);
  assert.equal(r.settled.stateHash,f.context.stateHash);
  const paid=await run([...verify(f.second),'--light',...index],f.fetcher);
  assert.equal(paid.estimate.grants[0].remaining,'73');
  assert.equal(paid.settled.actualSpent,'27');
  assert.equal(paid.settled.effect,'SPENT');
  assert.equal(paid.settled.status,'APPLIED');
  assert.equal(paid.settled.remainingBefore,'100');
  assert.equal(paid.settled.remainingAfter,'73');
});

test('a visible instruction and an optimistic estimate can coexist with a settled NO_OP',async()=>{
  const f=fixtures();
  Object.assign(f.result,{status:'NO_OP',effect:'NO_OP',failureReason:'INSUFFICIENT_BALANCE',
    remainingAfter:'100',actualSpent:'0',allocations:null});
  const r=await run([...verify(f.second),'--light',...index],f.fetcher);
  assert.equal(r.estimate.grants[0].remaining,'73');
  assert.equal(r.settled.actualSpent,'0');
  assert.equal(r.settled.failureReason,'INSUFFICIENT_BALANCE');
});

test('management requires the same script for every input; bad signature forms are ineligible',async()=>{
  const f=fixtures();
  for(const ix of [delegation,{operation:'revoke',grantId:f.grantId},{operation:'revoke_all'}]){
    const id=f.record(ix,[agent,owner],[agent],H+2);
    const c=(await run(verify(id),f.fetcher)).chain;
    assert.equal(c.authorization.allInputsSameScript,false);
    assert.equal(c.meetsStructuralChecks,false);
  }
  for(const witness of [['ff'.repeat(64)+'03'],['fe'.repeat(64)+'00'],['aa'.repeat(64),'00']]){
    const tx=f.record(f.payment,[agent],[receiver,owner],H+2,{witness});
    assert.equal((await run(verify(tx),f.fetcher)).chain.authorization.eligible,false);
  }
  for(const suffix of ['','01']){
    const tx=f.record(f.payment,[agent],[receiver,owner],H+2,{witness:['42'.repeat(64)+suffix]});
    assert.equal((await run(verify(tx),f.fetcher)).chain.authorization.eligible,true);
  }
});

test('ordinary Transfer, P2WPKH ALL and unconfirmed observations',async()=>{
  const f=fixtures();
  const transfer={operation:'transfer',assetLocator:{blockHeight:H-1,txIndex:3},
    allocations:[{receiverOutputIndex:1,amount:MAX_U128}]};
  const id=f.record(transfer,[agent,receiver],[owner],H+2);
  const c=(await run(verify(id),f.fetcher)).chain;
  assert.equal(c.authorization.scriptType,'P2WPKH');
  assert.equal(c.authorization.sighash,'ALL');
  assert.equal(c.recipients[0].amount,String(MAX_U128));
  assert.deepEqual(c.assetLocator,transfer.assetLocator);
  const bad=f.record(transfer,[receiver],[agent],H+2,{witness:['30'.repeat(70)+'03','02'+'22'.repeat(32)]});
  assert.equal((await run(verify(bad),f.fetcher)).chain.meetsStructuralChecks,false);
  f.put('/tx/'+id+'/status',{confirmed:false});
  const x=await run([...verify(id),'--light'],f.fetcher);
  assert.equal(x.chain.height,null);
  assert.equal(x.chain.txIndex,null);
  assert.equal(x.estimate.status,'UNKNOWN');
});

test('expiry inclusive and unconfirmed or incomplete histories do not masquerade as verified grants',async()=>{
  const f=fixtures();
  const at=f.record(f.payment,[agent],[receiver,owner],H+4);
  const later=f.record(f.payment,[agent],[receiver,owner],H+5);
  f.histories();
  f.setTip(H+6,'88'.repeat(32));
  const r=await run([...status,...light],f.fetcher);
  assert.equal(r.estimate.grants[0].remaining,'46');
  assert.equal(r.estimate.grants[0].status,'EXPIRED');
  assert.equal((await run([...verify(at),'--light'],f.fetcher)).estimate.targetEffect.disposition,'SPENT');
  assert.equal((await run([...verify(later),'--light'],f.fetcher)).estimate.targetEffect.reason,'GRANT_EXPIRED');
  for(const count of [5,251]){
    f.put('/address/'+agent.address,{chain_stats:{tx_count:count}});
    const bad=await run([...status,...light],f.fetcher);
    assert.equal(bad.estimate.status,'UNKNOWN');assert.equal(bad.estimate.grants,undefined);
    assert.equal(bad.settled,'UNKNOWN_WITHOUT_INDEXER');
  }
});

test('revocations, replacement and a stale context rerun the actual SDK transition',async()=>{
  for(const op of ['revoke','revoke_all','replace','stale']){
    const f=fixtures();
    let command;
    if(op==='replace'||op==='stale'){
      const revision=deriveGroupRevision(network,owner.account,agent.account,assetId,
        f.replies.get('/api/block-height/'+H),f.first);
      command={...delegation,cap:140n,expectedContext:deriveGrantContext(network,
        owner.account,agent.account,assetId,zero,revision,op==='stale'?74n:73n)};
    } else command={operation:op,grantId:f.grantId};
    const txid=f.record(command,[owner],[agent],H+2);
    f.histories();
    const x=await run([...status,...light],f.fetcher);
    if(op==='stale'){assert.equal(x.estimate.status,'UNKNOWN');continue;}
    assert.equal(x.estimate.grants[0].status,{revoke:'REVOKED',revoke_all:'OLD_EPOCH',replace:'REPLACED'}[op]);
    assert.equal(x.estimate.grants[0].remaining,null);
    if(op==='replace') {
      assert.equal(x.estimate.grants[1].grantId,deriveGrantId(network,txid,owner.account,assetId));
      assert.equal(x.estimate.grants[1].remaining,'140');
    }
  }
});

test('fixed seed 20261228: a partition of the remaining allowance cannot spend more than its cap',async()=>{
  let seed=20261228;
  for(let i=0;i<32;i++){
    const f=fixtures();
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    const amount=1n+BigInt(seed%90);
    f.record({...f.payment,allocations:[{receiverOutputIndex:1,amount}]},[agent],[receiver],H+2);
    f.histories();
    const grant=(await run([...status,...light],f.fetcher)).estimate.grants[0];
    assert.equal(BigInt(grant.remaining)+(amount>73n?0n:amount)+27n,BigInt(grant.cap));
  }
});

test('address codec round trips both supported witness programs',()=>{
  for(let n=0;n<256;n++)for(const [prefix,size] of [['0014',20],['5120',32]]){
    const script=prefix+n.toString(16).padStart(2,'0').repeat(size);
    assert.equal(addressInfo(addressOf(script)).scriptPubKey,script);
  }
});

test('source disagreement, malformed status, Merkle divergence and indexer contradictions fail closed',async()=>{
  const f=fixtures();
  const paths=['/tx/'+f.second+'/status','/tx/'+f.second+'/merkle-proof','/tx/'+f.second+'/hex'];
  const cross=[...verify(f.second),'--cross-check','https://blockstream.info/api'];
  const checked=await run(cross,f.fetcher);
  assert.equal(checked.chain.sources,2);
  for(const [path,value] of [[paths[0],{confirmed:false}],[paths[1],{pos:0}],[paths[2],'aa']]){
    await assert.rejects(run(cross,(url,opts)=>url==='https://blockstream.info/api'+path?
      (typeof value==='string'?new Response(value):Response.json(value)):f.fetcher(url,opts)));
  }
  for(const [path,value] of [[paths[0],{confirmed:'false'}],[paths[1],{pos:0,merkle:[],block_height:H+1}],
    [paths[2],'00'],['/block-height/'+(H+1),'11'.repeat(32)],['/block-height/0','00'.repeat(32)]]){
    const v=fixtures();v.put(path,value);
    await assert.rejects(run(verify(v.second),v.fetcher));
  }
  for(const mutate of [
    x=>x.result.position.txIndex++, x=>x.context.canonicalTip.height--,
    x=>x.context.agentKeyRulesSha256=zero, x=>x.context.activationRecordSha256='00'.repeat(32),x=>x.result.allocations[0].amount='99',
    x=>x.result.allocations[0].receiverAccount=agent.account,x=>x.result.remainingBefore='101',
    x=>x.context.status='HALTED',x=>x.result.grantId=zero,x=>x.result.actualSpent='28',
  ]){
    const v=fixtures();mutate(v);
    await assert.rejects(run([...verify(v.second),...index],v.fetcher));
  }
});

test('no secrets, redirects, unsupported options, timeout or raw service errors in output',async()=>{
  for(const argv of [['pay'],['--broadcast'],[...status,'--broadcast'],[...status,'--light'],
    [...status,'--indexer','https://not-local.invalid'],[...status,'--btc-api','https://x:y@invalid.test']]){
    await assert.rejects(run(argv,()=>assert.fail('no requests')));
  }
  for(const code of [302,429,500])await assert.rejects(run(status,()=>new Response('SENSITIVE',{status:code})),
    code===429?/RATE_LIMITED/:/SOURCE_UNAVAILABLE/);
  await assert.rejects(run(status,()=>{throw new DOMException('SENSITIVE','TimeoutError')}),/SOURCE_TIMEOUT/);
  await assert.rejects(run(status,()=>new Response('b'.repeat(200))),/RESPONSE_TOO_LARGE/);
});

test('the actual command reads a loopback fixture, writes one JSON and performs no POST',async t=>{
  const f=fixtures();
  const server=createServer(async(req,res)=>{
    assert.equal(req.method,'GET');
    const r=await f.fetcher('http://localhost'+req.url,{method:req.method});
    res.writeHead(r.status);res.end(await r.text());
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>server.close());
  const cli=fileURLToPath(new URL('./cli.mjs',import.meta.url));
  const url='http://127.0.0.1:'+server.address().port;
  const call=async args=>{
    const child=spawn(process.execPath,[cli,...args],{stdio:['ignore','pipe','pipe']});
    let out='',err='';child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>err+=b);
    const [code]=await once(child,'close');return {code,out,err};
  };
  const ok=await call([...verify(f.second),'--btc-api',url+'/api','--indexer',url,'--light']);
  assert.equal(ok.code,0,ok.err);
  assert.equal(JSON.parse(ok.out).settled.actualSpent,'27');
  const bad=await call(['pay','--broadcast','SENSITIVE']);
  assert.equal(bad.code,1);assert.equal(bad.out,'');assert.doesNotMatch(bad.err,/SENSITIVE/);
});

test('rejected UTXO and changed tip cannot produce a successful response',async()=>{
  const f=fixtures();
  f.replies.get('/api/address/'+agent.address+'/utxo')[0].value++;
  await assert.rejects(run(status,f.fetcher),/UTXO_MISMATCH/);
  let n=0;
  await assert.rejects(run(verify(f.second),(u,o)=>{
    if(u.endsWith('/block-height/'+(H+3)) && ++n===2) return new Response(zero);
    return f.fetcher(u,o);
  }),/TIP_CHANGED_RETRY/);
});

test('the local receipt must cover the exact ordinary transfer locator',async()=>{
  const f=fixtures(),assetLocator={blockHeight:H-1,txIndex:3};
  const tx=f.record({operation:'transfer',assetLocator,allocations:[{receiverOutputIndex:1,amount:9n}]},[agent],[owner],H+2);
  const result={position:{height:H+2,blockHash:f.replies.get('/api/block-height/'+(H+2)),txIndex:1,txid:tx},
    status:'APPLIED',operation:null,grantId:null,assetId,assetLocator,effect:null,remainingBefore:null,
    remainingAfter:null,actualSpent:null,failureReason:null,allocations:[{receiverAccount:owner.account,amount:'9'}]};
  f.replies.set('/agent-transaction/'+tx,{context:f.context,result});
  const args=[...verify(tx),...index];
  assert.equal((await run(args,f.fetcher)).settled.status,'APPLIED');
  result.assetLocator.txIndex=4;
  await assert.rejects(run(args,f.fetcher),/INDEXER_LOCATOR_MISMATCH/);
});

test('an indexer page must continue on exactly the same snapshot',async()=>{
  const f=fixtures();
  f.listing.nextCursor='next';
  const page={context:{...f.context,stateHash:zero},result:{agent:agent.account,grants:[],nextCursor:null}};
  f.replies.set('/agent-grants/'+agent.account+'?cursor=next',page);
  await assert.rejects(run([...status,...index],f.fetcher),/INDEXER_SNAPSHOT_CHANGED/);
  page.context=f.context;
  assert.equal((await run([...status,...index],f.fetcher)).settled.grants.length,1);
});

test('revocation without an Agent output is found through the owner history',async()=>{
  const f=fixtures();
  const id=f.record({operation:'revoke',grantId:f.grantId},[owner],[owner],H+2);
  f.histories();
  const checked=await run([...verify(id),'--light'],f.fetcher);
  assert.equal(checked.estimate.grants[0].status,'REVOKED');
  assert.equal(checked.estimate.targetEffect.disposition,'REVOKED');
});

test('last confirmed page is read before estimating and no UTXO amount is treated as an allowance',async()=>{
  const f=fixtures(), url='/address/'+owner.address;
  const history=f.replies.get('/api'+url+'/txs/chain');
  const extra=Array.from({length:24},(_,i)=>({txid:String(i).padStart(64,'0'),status:{
    confirmed:true,block_height:H-20,block_hash:'77'.repeat(32)}}));
  f.put(url,{chain_stats:{tx_count:26}});
  f.put(url+'/txs/chain',[...history,...extra.slice(0,23)]);
  f.put(url+'/txs/chain/'+extra[22].txid,[extra.at(-1)]);
  const r=await run([...status,...light],f.fetcher);
  assert.equal(r.estimate.grants[0].remaining,'73');
  assert(f.calls.some(x=>x.path.endsWith('/'+extra[22].txid)));
});

test('the grant block is too early, order within the next block decides payment versus revocation', async()=>{
  const {BitcoinReader}=await import('./reader.mjs');
  const {replay}=await import('./light.mjs');
  const f=fixtures();
  const id=f.record({operation:'revoke',grantId:f.grantId},[owner],[owner],H+2);
  const reader=new BitcoinReader(undefined,undefined,f.fetcher);
  await reader.start();
  const grant=await reader.observe(f.first),pay=await reader.observe(f.second),revoke=await reader.observe(id);
  function at(event,reference,i){
    return {chain:{...event.chain,blockHash:reference.chain.blockHash,height:reference.chain.height,txIndex:i},
      indexed:{...event.indexed,txIndex:i}};
  }
  const same=at(pay,grant,2);
  const r=replay(owner,agent,[same,grant],reader.head,same.chain);
  assert.equal(r.targetEffect.reason,'GRANT_NOT_ACTIVE');
  assert.equal(r.grants[0].remaining,'100');
  const before=at(revoke,pay,0),after=at(revoke,pay,2);
  assert.equal(replay(owner,agent,[pay,grant,before],reader.head,pay.chain).targetEffect.reason,'UNKNOWN_GRANT');
  assert.equal(replay(owner,agent,[after,pay,grant],reader.head,pay.chain).targetEffect.disposition,'SPENT');
  assert.throws(()=>replay(owner,agent,[grant,pay,at(revoke,pay,1)],reader.head),/CONFLICTING/);
});

test('an exhausted grant cannot pay again and an unresolvable grant never yields an estimate',async()=>{
  const f=fixtures();
  f.record({...f.payment,allocations:[{receiverOutputIndex:1,amount:73n}]},[agent],[receiver],H+2);
  f.histories();
  const r=await run([...status,...light],f.fetcher);
  assert.equal(r.estimate.grants[0].remaining,'0');
  assert.equal(r.estimate.grants[0].status,'EXHAUSTED');
  const id=f.record({...f.payment,grantId:'fe'.repeat(32)},[agent],[receiver,owner],H+3);
  f.setTip(H+4,'78'.repeat(32));f.histories();
  const x=await run([...verify(id),'--light'],f.fetcher);
  assert.equal(x.estimate.reason,'GRANT_ORIGIN_NOT_FOUND');
  assert.equal(x.settled,'UNKNOWN_WITHOUT_INDEXER');
});

test('next-block limit accounts for balance, maturity, epoch and the inclusive final block',async()=>{
  for(const [statusNow,created,expiry,balance,limit] of [
    ['ACTIVE',H,H+4,'44','44'],['ACTIVE',H,H+4,'95','73'],['ACTIVE',H,H+3,'95','0'],
    ['ACTIVE',H,H+4,'0','0'],['IMMATURE',H+3,H+4,'90','73'],['OLD_EPOCH',H,H+4,'95','0'],
    ['EXPIRED',H,H+2,'99','0']
  ]){
    const f=fixtures(),g=f.listing.grants[0];
    Object.assign(g,{status:statusNow,height:created,expiry,ownerBalance:balance,nextBlockLimit:limit});
    const r=await run([...status,...index],f.fetcher);
    assert.equal(r.settled.grants[0].nextBlockLimit,limit);
    g.nextBlockLimit='99';
    await assert.rejects(run([...status,...index],f.fetcher),/INDEXER_LIMIT_MISMATCH/);
  }
});

test('status with no indexer never treats the working address BTC as approved payment funds',async()=>{
  const f=fixtures();
  const reply=await run([...status,...light],f.fetcher);
  assert.equal(reply.settled,'UNKNOWN_WITHOUT_INDEXER');
  assert.deepEqual(Object.keys(reply.chain.utxos[0]).sort(),['blockHash','height','sats','txid','vout']);
  assert(!('ownerBalance' in reply.estimate.grants[0]));
  assert(!('nextBlockLimit' in reply.estimate.grants[0]));
  assert(!('approvedUtxos' in reply.chain));
});
