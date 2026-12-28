// This entry is only imported by the locally unlocked owner command. Never
// register a return action on the Agent socket.
import { isDeepStrictEqual } from 'node:util';
import { check, fingerprint } from '../chain.mjs';
import { BitcoinReader } from '../reader.mjs';
import { policy, point, points, sha } from './policy.mjs';
import { assertUnspent, funding, returnPlan, signReturn } from './transaction.mjs';
import { absent, boundOwner, locked, outpoints, samePolicy, reopen, sameInputs } from './recovery.mjs';
import { postOnce } from './payments.mjs';

function getReturn(db,id) {
  return db.prepare('SELECT * FROM owner_returns WHERE id=?').get(id);
}
function view(row) {
  return {status:row.status,txid:row.txid,receipt:JSON.parse(row.receipt),
    height:row.height,blockHash:row.block_hash};
}

// For a conflict, bind the block containing the spend to the operator's own
// verified local history at that exact height. Never free an input on a 404.
async function canonical(config,position,head,open) {
  check(config,'LOCAL_INDEX_CONFIG_REQUIRED');
  const openLocalQuery=open ?? (await import('@aibrc/indexer')).openLocalQuery;
  const q=await openLocalQuery(config);
  try {
    const s=q.status();
    check(s.network==='mainnet' && s.status==='READY' &&
      s.runtimeIdentity?.activationRecordSha256===fingerprint && s.lastVerifiedHeight===head.height &&
      s.canonicalTip?.height===head.height && s.canonicalTip?.hash===head.hash &&
      q.stateAt(position.height)?.blockHash===position.blockHash,'RETURN_BLOCK_UNVERIFIED');
  } finally {q.close();}
}

function eligible(db,p,selected,payment,ownId) {
  boundOwner(db,p);
  const row=payment && db.prepare('SELECT * FROM orders WHERE id=?').get(payment);
  if(payment) {
    check(row && (row.height===null || row.status==='REORG_PENDING'),'PENDING_PAYMENT_REQUIRED');
    const other=db.prepare('SELECT id FROM owner_returns WHERE payment=?').get(payment);
    check(!other || other.id===ownId,'RETURN_ALREADY_REQUESTED');
  }
  const original=row?outpoints(JSON.parse(row.receipt)):[];
  for(const id of selected) {
    point(id);
    const used=db.prepare('SELECT id FROM used WHERE outpoint=?').get(id);
    const reserved=db.prepare('SELECT id FROM return_coins WHERE outpoint=?').get(id);
    check(!reserved || reserved.id===ownId,'RETURN_INPUT_RESERVED');
    if (payment) {
      check(used?.id===payment && original.includes(id),'RETURN_MUST_SPEND_PENDING_INPUT');
    } else {
      check(!used,'NAME_PENDING_REQUEST_TO_RESOLVE');
    }
    check(p.feeOutpoints.includes(id),'RETURN_INPUT_NOT_APPROVED');
  }
  return row;
}

async function send(reader,row,raw,db) {
  const success=await postOnce(reader.fetcher,reader.sources[0],raw,row.txid);
  if(success) db.prepare("UPDATE owner_returns SET status='SUBMITTED' WHERE id=? AND height IS NULL").run(row.id);
  return view(getReturn(db,row.id));
}

async function checkReturn(vault,p,readPolicy,row,reader,args,open) {
  const {db}=vault;
  check(row,'RETURN_NOT_FOUND');
  const receipt=JSON.parse(row.receipt);
  const selected=outpoints(receipt);
  check(receipt.owner===p.owner.address && receipt.agent===p.agent.address,'OWNER_ADDRESS_MISMATCH');
  const current=()=>{
    samePolicy(vault,readPolicy,p);
    check(isDeepStrictEqual(row,getReturn(db,row.id)),'RECHECK_RETURN');
  };
  await reader.start();
  if (await absent(reader,row.txid)) {
    if (!args.rebroadcast || (row.height!==null && row.height<=reader.head.height &&
      await reader.blockHash(row.height)===row.block_hash)) return {txid:row.txid,status:'RETURN_UNRESOLVED'};
    const pending=eligible(db,p,selected,row.payment,row.id);
    if (pending) check(await absent(reader,pending.txid),'ORIGINAL_STILL_VISIBLE');
    const coins=await funding(reader,p,{utxos:selected},p.feeOutpoints);
    sameInputs(receipt,coins);
    await assertUnspent(reader,coins);
    await reader.finish();
    const raw=locked(db,()=>{
      current();
      eligible(db,p,selected,row.payment,row.id);
      return reopen(vault,'return',row,p);
    });
    return send(reader,row,raw,db);
  }
  const position=await reader.position(row.txid);
  if(!position.confirmed) return {txid:row.txid,status:'RETURN_UNCONFIRMED'};
  const tx=await reader.raw(row.txid);
  check(tx.outputs.length===1 && tx.outputs[0].scriptPubKeyHex===p.owner.scriptPubKey &&
    tx.outputs[0].valueSats===BigInt(receipt.returnSats) &&
    tx.inputs.length===selected.length && tx.inputs.every((i,n)=>i.txidDisplayBytes+':'+i.vout===selected[n]),
    'RETURN_TX_MISMATCH');
  await canonical(args.config,position,reader.head,open);
  await reader.finish();
  locked(db,()=>{
    current();
    if(row.payment) {
      const order=db.prepare('SELECT * FROM orders WHERE id=?').get(row.payment);
      check(order && (order.height===null || ['RETURN_CONFIRMED','REORG_PENDING'].includes(order.status)) && selected.every(k=>outpoints(JSON.parse(order.receipt)).includes(k)),
        'MISSING_SHARED_INPUT');
      db.prepare("UPDATE orders SET status='RETURN_CONFIRMED',height=?,block_hash=? WHERE id=?")
        .run(position.height,position.blockHash,row.payment);
      // Other inputs of the conflicting transaction can now be selected
      // again, but only if still approved and independently verified unspent.
      db.prepare('DELETE FROM used WHERE id=? AND outpoint NOT IN (SELECT outpoint FROM return_coins)')
        .run(row.payment);
    }
    db.prepare("UPDATE owner_returns SET status='RETURN_CONFIRMED',height=?,block_hash=? WHERE id=?")
      .run(position.height,position.blockHash,row.id);
  });
  return view(getReturn(db,row.id));
}

export async function ownerCommand(vault,readPolicy,mode,args,fetcher=fetch,open) {
  const {db}=vault, p=policy(readPolicy(),vault.agent);
  boundOwner(db,p);
  const id=args['request-id'];
  check(typeof id==='string' && /^[a-zA-Z0-9._-]{1,96}$/.test(id),'REQUEST_ID_REQUIRED');
  const reader=new BitcoinReader(p.btcApi,p.crossCheck,fetcher);
  const old=getReturn(db,id);
  if (mode==='return-check') return checkReturn(vault,p,readPolicy,old,reader,args,open);
  check(mode==='return-btc' && args['confirm-owner']===p.owner.address,'CONFIRM_POLICY_OWNER');
  const selected=points(args.utxo);
  const payment=args['resolve-request']??null;
  check(payment===null || /^[a-zA-Z0-9._-]{1,96}$/.test(payment),'INVALID_PAYMENT_REFERENCE');
  const rate=args['fee-rate'];
  check(typeof rate==='string' && /^[1-9][0-9]{0,8}$/.test(rate),'INVALID_FEE_RATE');
  const intent=sha(JSON.stringify([p.owner.address,selected,rate,payment]));
  if(old) {
    check(old.intent===intent,'REQUEST_ID_ALREADY_BOUND');
    return {...view(old),source:'LOCAL_JOURNAL'};
  }
  const pending=eligible(db,p,selected,payment);
  await reader.start();
  if(pending) check(await absent(reader,pending.txid),'ORIGINAL_STILL_VISIBLE');
  const inputs=await funding(reader,p,{utxos:selected},p.feeOutpoints);
  const draft=returnPlan(p,inputs,Number(rate));
  await assertUnspent(reader,inputs);
  await reader.finish();
  const receipt={txid:draft.txid,owner:p.owner.address,agent:p.agent.address,
    inputs:inputs.map(({txid,vout,value})=>({txid,vout,sats:value})),
    returnSats:draft.outputs[0].value,feeSats:draft.fee};
  if(!args.broadcast) return {status:'RETURN_PREVIEW',receipt};
  if(pending) check(await absent(reader,pending.txid),'ORIGINAL_STILL_VISIBLE');
  await assertUnspent(reader,inputs);
  await reader.finish();
  const {row,raw}=locked(db,()=>{
    samePolicy(vault,readPolicy,p);
    check(!getReturn(db,id),'RECHECK_RETURN');
    boundOwner(db,p,true);
    eligible(db,p,selected,payment);
    db.prepare("INSERT INTO owner_returns(id,txid,intent,receipt,payment,status) VALUES (?,?,?,?,?,'BROADCAST_UNKNOWN')")
      .run(id,draft.txid,intent,JSON.stringify(receipt),payment);
    for(const outpoint of selected)
      db.prepare('INSERT INTO return_coins VALUES (?,?)').run(outpoint,id);
    const row=getReturn(db,id);
    const raw=signReturn(vault,p,draft);
    vault.save('return',row,raw);
    return {row,raw};
  });
  return send(reader,row,raw,db);
}
