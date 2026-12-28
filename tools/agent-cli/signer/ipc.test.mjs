// Real client, signer process, SQLite, Unix socket and HTTP on loopback only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { addressInfo } from '../chain.mjs';
import { fakeChain } from './fixtures.mjs';

const signer=fileURLToPath(new URL('local.mjs',import.meta.url));
const client=fileURLToPath(new URL('../cli.mjs',import.meta.url));

test('local keygen, preview, broadcast lost after acceptance, restart, reconcile and independent verify',
  {timeout:30000},async t=>{
    const root=mkdtempSync(join(tmpdir(),'ipc-'));
    const dir=join(root,'vault'), socket=join(root,'agent.sock');
    const pass=randomBytes(32).toString('base64');
    const children=new Set();
    function start(file,args) {
      const child=spawn(process.execPath,[file,...args],{stdio:['pipe','pipe','pipe'],env:{HOME:root,NODE_NO_WARNINGS:'1'}});
      children.add(child);
      child.once('close',()=>children.delete(child));
      child.stdin.end(file===signer?pass+'\n':'');
      return child;
    }
    async function cmd(file,args,code=0){
      const child=start(file,args);
      let text='',err='';
      child.stdout.on('data',b=>text+=b);child.stderr.on('data',b=>err+=b);
      const [exit]=await once(child,'close');
      assert(!text.includes(pass) && !err.includes(pass));
      assert.equal(exit,code);
      if(code){assert.equal(text,'');return JSON.parse(err);}
      assert.equal(err,'');
      return JSON.parse(text);
    }
    async function launch() {
      const daemon=start(signer,['serve','--dir',dir,'--socket',socket]);
      const [ready]=await once(daemon.stdout,'data',{signal:AbortSignal.timeout(8000)});
      assert.equal(JSON.parse(ready).status,'READY');
      return daemon;
    }
    t.after(()=>{for(const c of children)c.kill();rmSync(root,{recursive:true,force:true});});
    const pub=await cmd(signer,['init','--dir',dir,'--type','p2tr']);
    assert.deepEqual(Object.keys(pub),['network','type','address']);
    assert(pub.address.startsWith('bc1p'));
    const f=fakeChain(addressInfo(pub.address));
    const server=createServer(async(req,res)=>{
      let body='';for await(const chunk of req)body+=chunk;
      const r=await f.mock('http://127.0.0.1'+req.url,{method:req.method,body,redirect:'error'});
      if(req.method==='POST'){res.destroy();return;}
      res.writeHead(r.status);res.end(await r.text());
    });
    server.listen(0,'127.0.0.1');await once(server,'listening');
    t.after(()=>server.close());
    const url='http://127.0.0.1:'+server.address().port;
    const config={...f.policy,btcApi:url+'/api',indexer:url};
    writeFileSync(join(dir,'policy.json'),JSON.stringify(config),{mode:0o600});
    const daemon=await launch();
    const pay=['pay','--socket',socket,'--to',f.pay.to,'--amount','1.25','--grant-id',f.grant.grantId,'--fee-rate','2'];
    const live=[...pay,'--broadcast','--request-id','offline-order-1'];
    const preview=await cmd(client,pay);
    assert.equal(preview.status,'PREVIEW');assert.equal(f.posts.length,0);
    assert.equal((await cmd(client,[...pay,'--broadcast'],1)).error,'REQUEST_ID_REQUIRED');
    const sent=await cmd(client,live);
    assert.equal(sent.status,'BROADCAST_UNKNOWN');
    assert.equal(sent.txid,preview.receipt.txid);
    assert.equal(f.posts.length,1);
    daemon.kill('SIGTERM');await once(daemon,'close');
    assert(!existsSync(socket));
    const again=await launch();
    const retry=await cmd(client,live);
    assert.equal(retry.txid,sent.txid);assert.equal(f.posts.length,1);
    f.confirm(f.posts[0]);
    const done=await cmd(client,['reconcile','--socket',socket,'--request-id','offline-order-1']);
    assert.equal(done.status,'APPLIED');
    const verified=await cmd(client,['verify','--txid',done.txid,'--btc-api',url+'/api','--indexer',url]);
    assert.equal(verified.settled.actualSpent,'125000000');
    assert.equal(verified.chain.recipients[0].address,f.pay.to);
    assert.equal(verified.chain.authorization.address,pub.address);
    assert.equal(f.posts.length,1);
    again.kill('SIGTERM');await once(again,'close');
  });
