// One newline-terminated JSON request per local Unix connection.
// No private key or serialized signed transaction in either direction.
import { createConnection } from 'node:net';
import { isAbsolute } from 'node:path';
import { check, ReadError } from './chain.mjs';

export function checkSocket(path) {
  check(typeof path==='string' && isAbsolute(path) && Buffer.byteLength(path)<=100 &&
    !path.includes('\0'),'ABSOLUTE_SOCKET_REQUIRED');
}

export function line(socket, limit, milliseconds) {
  return new Promise((resolve,reject)=>{
    let bytes=0;
    const chunks=[];
    const fail=()=>{clearTimeout(timer);reject(new ReadError('LOCAL_CONNECTION_FAILED'));};
    const timer=setTimeout(()=>{socket.destroy();fail();},milliseconds);
    socket.on('error',fail);
    socket.once('close',fail);
    socket.on('data',chunk=>{
      bytes+=chunk.length;
      if (bytes>limit) {socket.destroy();fail();return;}
      chunks.push(chunk);
      if (chunk.includes(10)) {
        socket.pause();
        clearTimeout(timer);
        try {resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));}
        catch {fail();}
      }
    });
  });
}

export async function sendPayment(command,v) {
  checkSocket(v.socket);
  const message=command==='reconcile'?{action:'reconcile',id:v['request-id'],rebroadcast:v.rebroadcast}:
    {action:v.broadcast?'broadcast':'preview',id:v['request-id'],grantId:v['grant-id'],
      amount:v.amount,to:v.to,feeRate:v['fee-rate'],utxos:v.utxo};
  check(message.action==='preview'||message.id,'REQUEST_ID_REQUIRED');
  const socket=createConnection({path:v.socket});
  try {
    const reply=line(socket,131072,120000);
    socket.write(JSON.stringify(message)+'\n');
    const result=await reply;
    if(result?.error) throw new ReadError(typeof result.error==='string' &&
      /^[A-Z_]{1,80}$/.test(result.error)?result.error:'SIGNER_REFUSED');
    check(result && typeof result.status==='string','SIGNER_UNAVAILABLE');
    return result;
  } catch(e) {
    if(e instanceof ReadError && e.message!=='LOCAL_CONNECTION_FAILED')throw e;
    throw new ReadError(message.action==='broadcast'?'CHECK_ORIGINAL_REQUEST_ID':'SIGNER_UNAVAILABLE');
  } finally {socket.destroy();}
}
