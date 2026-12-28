import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { alice, bob, carol, aliceKey, bobKey, carolKey, chainFixture, tx, block, serveFixture } from './fixtures.mjs';
const { loadContext, openSession, openLocalQuery } = await import(process.env.INDEXER_TEST_MODULE ?? '../dist/index.js');
const sdk = await import(process.env.INDEXER_TEST_SDK ?? '@aibrc/protocol');
const sha = b => createHash('sha256').update(b).digest('hex');
const base = sha('test manifest');
const record = (k1, k9) => ({ network:'regtest', k1, k9, protocolManifestSha256:base,
  agentKeyRulesSha256:'576d42355f177f62d2e8eecbe2ebe493fbdeed2e8fe46d8bc5b5487b98c9e52c',
  deliveryRulesSha256:'1289c1323dc05147509293503bca83066d509296ab729bab9bc19afb2235b5af' });
const wire = obj => JSON.stringify(obj)+'\n';
const id = t => t.decoded.txidDisplayBytes;
const push = bytes => '6a'+bytes.length.toString(16).padStart(2,'0')+bytes.toString('hex');

function chain() {
  const { genesis, first } = chainFixture();
  const network = sdk.NetworkId.REGTEST;
  const assetId = sdk.deriveAssetId({ network, deployTxid:id(first.all[1]), ownerOutputIndex:1,
    canonicalNameBytes:Buffer.from('DEMO') },sdk.namePolicyContextForBlock(sdk.NAME_POLICY_V1_SCHEDULE,1));
  const create = (amount,nonce,vout=2) => tx({ nonce,scripts:[
    push(sdk.encodeDelivery(network,{kind:'CREATE',authVin:0,assetId,amount,vout})),carol,bob] });
  const c = create(150n,10), invalid = create(2000n,11), other = create(25n,12,1);
  const move = tx({ prev:{txid:id(c),vout:2},prevScript:bob,scripts:[
    push(sdk.encodeDelivery(network,{kind:'MOVE',assetId,count:1,legs:[{kind:1,vout:1,amount:150n}]})),carol] });
  const implicit = tx({prev:{txid:id(move),vout:1},prevScript:carol,scripts:[alice]});
  const zero='00'.repeat(32);
  const grant = tx({nonce:14,scripts:[push(sdk.encodeAgentKeyInstruction({network,operation:'delegate',
    authInputIndex:0,agentOutputIndex:1,assetId,expiry:50,cap:60n,
    expectedContext:sdk.deriveGrantContext(network,aliceKey,bobKey,assetId,zero,zero,0n)})),bob]});
  const pay = nonce=>tx({nonce,prevScript:bob,scripts:[push(sdk.encodeAgentKeyInstruction({
    network,operation:'transfer_for',authInputIndex:0,grantId:sdk.deriveGrantId(network,id(grant),aliceKey,assetId),
    allocations:[{receiverOutputIndex:1,amount:5n}]})),carol]});
  const early=pay(15), valid=pay(16);
  const second=block(2,first.hash,[grant,early,c,invalid,other,move]);
  const third=block(3,second.hash,[implicit,valid]);
  const fourth=block(4,third.hash,[]);
  const alt=block(2,first.hash,[],4), alt3=block(3,alt.hash,[],4);
  return {assetId, c, invalid, other, move, implicit, early, valid,
    blocks:[genesis,first,second,third,fourth], fork:[genesis,first,alt,alt3]};
}
async function setup(t,depth=6) {
  const fixture=chain(), dir=mkdtempSync(join(tmpdir(),'activation-'));
  const rpc=await serveFixture(fixture.blocks.slice(0,2));
  t.after(async()=>{await rpc.close();rmSync(dir,{recursive:true,force:true});});
  const cfg=join(dir,'indexer.json'), file=join(dir,'record.json'), db=join(dir,'state.sqlite');
  const config={network:'regtest',rpc:{url:rpc.url},http:{port:0},databasePath:db,rollbackRetentionDepth:depth,
    testContext:{genesisHeight:1,namePolicyVersion:1}};
  function set(raw,digest=sha(raw)) {
    writeFileSync(file,raw);
    Object.assign(config.testContext,{activationFile:file,protocolManifestSha256:base,activationRecordSha256:digest});
    writeFileSync(cfg,wire(config));
  }
  writeFileSync(cfg,wire(config));
  async function sync(blocks) {
    rpc.state.chain=blocks;
    const session=await openSession(cfg);
    try { return await session.sync(); } finally { session.close(); }
  }
  async function read(run) {
    const q=await openLocalQuery(cfg);
    try { return run(q); } finally { q.close(); }
  }
  return {...fixture,rpc,cfg,file,db,config,set,sync,read};
}

test('activation bytes, order, network, heights, base, both rules and independent digest are mandatory',async t=>{
  const f=await setup(t), r=record(2,3), raw=wire(r);
  f.set(raw);
  const ctx=loadContext(f.cfg);
  assert.equal(ctx.schedule.activationRecordSha256,sha(raw));
  assert.equal(ctx.schedule.agentKey.protocolManifestSha256,sha(raw));
  assert.equal(ctx.schedule.deliveryActivationHeight,3);
  assert.equal(ctx.schedule.agentKey.activationHeight,2);
  for(const corrupt of [raw.trim(),raw+'\n',raw.replace('\n','\r\n'),raw.replace('2,','2.0,'),
    raw.replace('{','{"k1":2,'),wire({...r,x:1}),wire({k1:2,...r}),wire({...r,network:'mainnet'}),
    wire({...r,k9:500000000}),wire({...r,k1:1}),wire({...r,k1:2.5}),wire({...r,k9:'3'}),
    ...['protocolManifestSha256','agentKeyRulesSha256','deliveryRulesSha256'].map(k=>wire({...r,[k]:sha('wrong')}))]){
    f.set(corrupt);assert.throws(()=>loadContext(f.cfg),/ACTIVATION_RECORD_INVALID/);
  }
  f.set(wire(record(2,4)),sha(raw));
  await assert.rejects(openSession(f.cfg),/ACTIVATION_RECORD_INVALID/);
  rmSync(f.file);
  assert.throws(()=>loadContext(f.cfg),/ACTIVATION_RECORD_INVALID/);
  assert.equal(f.rpc.calls.length,0);
});

for(const [k1,k9] of [[2,8],[8,2],[2,2],[3,2],[2,3]])test('rules and rollback K1='+k1+' K9='+k9,async t=>{
  const f=await setup(t);
  const old=await f.sync(f.blocks.slice(0,2));
  f.set(wire(record(k1,k9)));
  assert.equal((await f.sync(f.blocks.slice(0,2))).stateHash,old.stateHash);
  await f.sync(f.blocks.slice(0,3));
  await f.sync(f.blocks);
  await f.read(({query,stateAt})=>{
    const lookup=tx=>query.getTransferByTxid(id(tx));
    for(const entry of [f.invalid,f.implicit,f.move,f.early]) assert.equal(lookup(entry),null);
    assert.equal(lookup(f.valid)?.allocations[0].amount,k1===2?'5':undefined);
    if (k9===2) {
      assert.deepEqual(lookup(f.c),{txidDisplayBytes:id(f.c),blockHeight:2,txIndex:3,assetId:f.assetId,
        status:'APPLIED',deliveryVout:2,allocations:[{receiverAccount:bobKey,amount:'150'}]});
      assert.equal(lookup(f.other).deliveryVout,1);
      assert.equal(lookup(f.other).allocations[0].receiverAccount,carolKey);
      assert.equal(query.listRecipientTransfers({assetId:f.assetId,recipientAccount:bobKey,fromHeight:1,toHeight:4}).items.length,0);
      assert.equal(query.getBalance(f.assetId,carolKey).balance,k1===2?'155':'150');
    } else assert.equal(lookup(f.c),null);
    assert.equal(stateAt(2).blockHash,f.blocks[2].hash);
  });
  const original=await f.read(q=>q.status().stateHash);
  await f.sync(f.fork);
  await f.read(q=>{
    assert.equal(q.query.getTransferByTxid(id(f.c)),null);
    assert.equal(q.stateAt(2).blockHash,f.fork[2].hash);
  });
  assert.equal((await f.sync(f.blocks)).stateHash,original);
  f.set(wire(record(k1+1,k9+1)));
  await assert.rejects(openLocalQuery(f.cfg));
});

test('historical CREATE survives spend and header retention',async t=>{
  const f=await setup(t,2);
  f.set(wire(record(2,2)));
  await f.sync(f.blocks);
  const db = new DatabaseSync(f.db,{readOnly:true});
  try {
    assert.equal(db.prepare('SELECT * FROM canonical_blocks WHERE height=2').get(),undefined);
    assert.equal(db.prepare('SELECT * FROM delivery_outputs WHERE txid=?').get(id(f.c)),undefined);
  } finally { db.close(); }
  await f.read(q=>assert.equal(q.query.getTransferByTxid(id(f.c)).deliveryVout,2));
});

test('a legacy checkpoint beyond either activation requires replay',async t=>{
  const f=await setup(t);
  await f.sync(f.blocks.slice(0,3));
  for(const [k1,k9] of [[2,8],[8,2],[2,2]]) {
    f.set(wire(record(k1,k9)));
    await assert.rejects(openSession(f.cfg),/AGENT_KEY_HISTORY_REPLAY_REQUIRED|SQLITE_RUNTIME_IDENTITY_MISMATCH/);
  }
  f.set(wire(record(3,3)));
  assert.equal((await f.sync(f.blocks)).status,'READY');
});

test('an installed activation cannot disappear or be replaced during sync',async t=>{
  const f=await setup(t);
  f.set(wire(record(2,2)));
  const s=await openSession(f.cfg);
  try {
    await s.sync();
    f.set(wire(record(3,3)));
    await assert.rejects(s.sync(),/CONFIG_CHANGED_RESTART_REQUIRED/);
    rmSync(f.file);
    await assert.rejects(s.sync(),/ACTIVATION_RECORD_INVALID/);
  } finally { s.close(); }
});

test('local Agent Key CLI and loopback GET use one checkpoint, report NO_OP and track rollback',async t=>{
  const {spawn,execFileSync,spawnSync}=await import('node:child_process');
  const {fileURLToPath}=await import('node:url');
  const {once}=await import('node:events');
  const cli=process.env.INDEXER_TEST_CLI ?? fileURLToPath(new URL('../dist/cli.js',import.meta.url));
  const f=await setup(t);
  f.set(wire(record(2,2)));
  await f.sync(f.blocks);
  const call=(command,key)=>JSON.parse(execFileSync(process.execPath,
    [cli,command,'--config',f.cfg,key],{encoding:'utf8',stdio:['ignore','pipe','pipe']}));
  const start=async(command)=>{
    const child=spawn(process.execPath,[cli,command,'--config',f.cfg],{stdio:['ignore','pipe','ignore']});
    t.after(()=>child.kill());
    const [data]=await once(child.stdout,'data',{signal:AbortSignal.timeout(8000)});
    return 'http://127.0.0.1:'+JSON.parse(data).port;
  };
  const url=await start('serve-agent');
  const original=await start('serve');
  assert.equal((await fetch(original+'/agent-grants/'+bobKey)).status,404);
  assert.equal((await fetch(original+'/agent-transaction/'+id(f.valid))).status,404);
  assert.equal((await fetch(url+'/status')).status,404);
  assert.equal((await fetch(original+'/status')).status,200);
  const calls=f.rpc.calls.length;
  const grants=call('agent-grants',bobKey);
  assert.equal(grants.context.canonicalTip.height,4);
  assert.equal(grants.context.status,'READY');
  assert.equal(grants.result.grants.length,1);
  const [item]=grants.result.grants;
  assert.deepEqual([item.owner,item.assetId,item.height,item.cap,item.remaining,item.expiry,item.status],
    [aliceKey,f.assetId,2,'60','55',50,'ACTIVE']);
  assert.equal(item.nextBlockLimit,'55');
  assert.equal(item.ownerBalance,'820');
  assert.equal(grants.context.agentKeyRulesSha256,record(2,2).agentKeyRulesSha256);
  const payment=call('agent-transaction',id(f.valid));
  assert.deepEqual(payment.context,grants.context);
  assert.equal(payment.result.grantId,item.grantId);
  assert.equal(payment.result.effect,'SPENT');
  assert.equal(payment.result.actualSpent,'5');
  assert.equal(payment.result.remainingBefore,'60');
  assert.equal(payment.result.remainingAfter,'55');
  assert.deepEqual(payment.result.allocations,[{receiverAccount:carolKey,amount:'5'}]);
  const failed=call('agent-transaction',id(f.early));
  assert.equal(failed.result.status,'NO_OP');
  assert.equal(failed.result.failureReason,'GRANT_NOT_ACTIVE');
  assert.equal(failed.result.allocations,null);
  for(const [name,key,want] of [['agent-grants',bobKey,grants],['agent-transaction',id(f.valid),payment]]){
    const response=await fetch(url+'/'+name+'/'+key);
    assert.equal(response.status,200);
    assert.deepEqual(await response.json(),want);
    assert.equal((await fetch(url+'/'+name+'/bad')).status,400);
    assert.equal((await fetch(url+'/'+name+'/'+key+'?unknown=1')).status,400);
  }
  assert.equal(f.rpc.calls.length,calls);
  await f.sync(f.fork);
  assert.deepEqual(call('agent-grants',bobKey).result.grants,[]);
  assert.equal(call('agent-transaction',id(f.valid)).result.status,'UNKNOWN');
  f.config.http.host='0.0.0.0';
  f.set(wire(record(2,2)));
  const refused=spawnSync(process.execPath,[cli,'serve-agent','--config',f.cfg],
    {encoding:'utf8',timeout:5000});
  assert.equal(refused.status,1);
  assert.match(refused.stderr,/AGENT_QUERY_LOOPBACK_REQUIRED/);
});
