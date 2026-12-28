import { createServer } from 'node:net';
import { once } from 'node:events';
import { parseArgs } from 'node:util';
import { dirname, isAbsolute } from 'node:path';
import { chmodSync, chownSync, lstatSync, realpathSync } from 'node:fs';
import { check, ReadError } from '../chain.mjs';
import { checkSocket, line } from '../socket.mjs';
import { paymentService } from './payments.mjs';
import { initialize, openVault, readPolicy } from './vault.mjs';
import { policy } from './policy.mjs';

process.umask(0o077);
const errorCode=e=>e instanceof ReadError?e.message:'LOCAL_SIGNER_FAILURE';
const show=object=>console.log(JSON.stringify(object));

// Use an OS pipe from an operator's secret manager. Never prompt for a
// private key, include the passphrase in argv, or inherit it from the Agent.
async function unlockInput() {
  check(!process.stdin.isTTY,'PIPE_UNLOCK_SECRET');
  const pass=Buffer.alloc(1025);
  let n=0;
  try {
    for await (const chunk of process.stdin) {
      check(n+chunk.length<=pass.length,'INVALID_UNLOCK_INPUT');
      n+=chunk.copy(pass,n);
      chunk.fill(0);
    }
    if(n && pass[n-1]===10) n--;
    check(n>=16 && n<=1024,'INVALID_UNLOCK_INPUT');
    return pass.subarray(0,n);
  } catch (e) {pass.fill(0);throw e;}
}

async function main([mode,...args]) {
  if(mode==='--help') {
    console.log('init --dir NEW_ABSOLUTE_DIRECTORY --type p2wpkh|p2tr\nserve --dir PRIVATE_DIRECTORY --socket ABSOLUTE_SOCKET [--socket-gid LOCAL_GROUP]\nreturn-btc --dir PRIVATE_DIRECTORY --request-id ID --confirm-owner ADDRESS --utxo TXID:VOUT --fee-rate RATE [--resolve-request ID] [--broadcast]\nreturn-check --dir PRIVATE_DIRECTORY --request-id ID --config INDEXER_CONFIG [--rebroadcast]\nAll require a local unlock secret on stdin. Do not send it to the Agent.');
    return;
  }
  const commands={
    init:['dir','type'],serve:['dir','socket','socket-gid'],
    'return-btc':['dir','request-id','confirm-owner','utxo','fee-rate','resolve-request','broadcast'],
    'return-check':['dir','request-id','config','rebroadcast'],
  };
  check(Object.hasOwn(commands,mode),'INVALID_LOCAL_COMMAND');
  const options=Object.fromEntries(commands[mode].map(k=>[k,{
    type:['broadcast','rebroadcast'].includes(k)?'boolean':'string',multiple:k==='utxo',
  }]));
  const {values,tokens}=parseArgs({args,strict:true,tokens:true,options});
  const unique=tokens.filter(t=>t.name!=='utxo');
  check(typeof values.dir==='string' && isAbsolute(values.dir) &&
    unique.length===new Set(unique.map(t=>t.name)).size,'INVALID_ARGUMENTS');
  const gid=values['socket-gid'];
  if(mode==='serve') {
    checkSocket(values.socket);
    const parent=dirname(values.socket);
    const info=lstatSync(parent);
    check(realpathSync(parent)===parent && info.isDirectory() && info.uid===process.getuid() &&
      !(info.mode & 0o022),'PROTECTED_SOCKET_DIR_REQUIRED');
    if (gid!==undefined) {
      check(/^[1-9][0-9]{0,8}$/.test(gid) && process.getgroups().includes(Number(gid)),
        'INVALID_SOCKET_GROUP');
    }
  }
  const pass=await unlockInput();
  let vault;
  try {
    if(mode==='init') return show(initialize(values.dir,values.type ?? 'p2wpkh',pass));
    vault=openVault(values.dir,pass);
  } finally { pass.fill(0); }
  try {
    const config=()=>readPolicy(values.dir);
    if (mode!=='serve') {
      const {ownerCommand}=await import('./owner-return.mjs');
      return show(await ownerCommand(vault,config,mode,values));
    }
    policy(config(),vault.agent);
    const handle=paymentService(vault,config);
    const server=createServer(async socket=>{
      // Keep the in-flight request alive after a caller disconnects so
      // closing the socket cannot undo or repeat a committed operation.
      let reply;
      try { reply=await handle(await line(socket,32768,5000)); }
      catch(e) { reply={error:errorCode(e)}; }
      socket.end(JSON.stringify(reply)+'\n');
    });
    server.maxConnections=16;
    server.listen({path:values.socket});
    await once(server,'listening');
    if (gid!==undefined) chownSync(values.socket,process.getuid(),Number(gid));
    chmodSync(values.socket,gid===undefined?0o600:0o660);
    const stop=()=>server.close();
    process.once('SIGTERM',stop);
    process.once('SIGINT',stop);
    show({status:'READY',address:vault.agent.address});
    await once(server,'close');
  } finally { vault.close(); }
}
main(process.argv.slice(2)).catch(e=>{
  console.error(JSON.stringify({error:errorCode(e)}));process.exitCode=1;
});
