// Common rules for a payment and an owner-only return. No signing here.
import { decodeBitcoinTransaction } from '@aibrc/protocol/decoder';
import { check } from '../chain.mjs';
import { isDeepStrictEqual } from 'node:util';
import { policy } from './policy.mjs';

export function locked(db,fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value=fn();
    db.exec('COMMIT');
    return value;
  } catch(e) {
    if(db.isTransaction) db.exec('ROLLBACK');
    throw e;
  }
}

export function boundOwner(db,p,write=false) {
  const owner=db.prepare('SELECT address FROM owner_binding WHERE id=1').get()?.address;
  if(owner) check(owner===p.owner.address,'OWNER_ADDRESS_MISMATCH');
  else if(write) db.prepare('INSERT INTO owner_binding VALUES (1,?)').run(p.owner.address);
}

export function samePolicy(vault,readPolicy,p) {
  check(isDeepStrictEqual(policy(readPolicy(),vault.agent),p),'POLICY_CHANGED');
  boundOwner(vault.db,p);
}

// An empty reply, timeout, rate limit or one disagreeing source is not absence.
// A 404 never releases a coin or closes a payment.
export async function absent(reader,id) {
  let missing=0;
  for (const root of reader.sources) {
    for (const suffix of ['status','hex']) {
      const r=await reader.fetcher(root+'/tx/'+id+'/'+suffix,
        {method:'GET',redirect:'error',credentials:'omit',signal:AbortSignal.timeout(12000)});
      await r.body?.cancel().catch(()=>{});
      check(!r.redirected && [200,404].includes(r.status),'LOOKUP_UNAVAILABLE');
      if(r.status===404) missing++;
    }
  }
  check(missing===0 || missing===reader.sources.length*2,'LOOKUP_CONFLICT');
  return missing>0;
}

export function reopen(vault,kind,row,p) {
  const raw=vault.original(kind,row);
  const tx=decodeBitcoinTransaction(raw);
  const r=JSON.parse(row.receipt);
  check(tx.hasWitness && tx.txidDisplayBytes===row.txid && r.txid===row.txid &&
    r.agent===p.agent.address && r.inputs.length===tx.inputs.length &&
    tx.inputs.every((x,i)=>x.txidDisplayBytes===r.inputs[i].txid && x.vout===r.inputs[i].vout),
    'ORIGINAL_MISMATCH');
  check(r.feeSats<=p.maxFeeSats && r.feeSats<=tx.vsize*p.maxFeeRate,'LOCAL_FEE_LIMIT');
  return raw;
}

export function sameInputs(receipt,coins) {
  check(coins.length===receipt.inputs.length && coins.every((v,i)=>
    v.txid===receipt.inputs[i].txid && v.vout===receipt.inputs[i].vout &&
    v.value===receipt.inputs[i].sats),'ORIGINAL_INPUT_MISMATCH');
}

export const outpoints=r=>r.inputs.map(v=>v.txid+':'+v.vout);
