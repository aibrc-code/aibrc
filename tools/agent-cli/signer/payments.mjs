import { isDeepStrictEqual } from 'node:util';
import { BitcoinReader } from '../reader.mjs';
import { settled } from '../settlement.mjs';
import { check } from '../chain.mjs';
import { policy, request, allowed } from './policy.mjs';
import { absent, reopen, samePolicy, boundOwner, sameInputs, outpoints, locked } from './recovery.mjs';
import { build, funding, assertUnspent, signChecked, summary } from './transaction.mjs';

function known(row) {
  const receipt=JSON.parse(row.receipt);
  if(row.status==='REORG_PENDING') return {status:row.status,txid:row.txid,receipt,next:'RECONCILE_ORIGINAL_TXID'};
  if(row.status==='RETURN_CONFIRMED')
    return {status:row.status,txid:row.txid,receipt,returnHeight:row.height,next:'CHECK_OWNER_RETURN'};
  return {status:row.status,txid:row.txid,receipt,
    confirmedHeight:row.height,blockHash:row.block_hash,
    next:row.height===null?'RECONCILE_ORIGINAL_TXID':'CHECK_CANONICAL_HISTORY'};
}
function previous(db,req) {
  if(req.action==='preview') return;
  const row=db.prepare('SELECT * FROM orders WHERE id=?').get(req.id);
  if (row && req.action!=='reconcile') check(row.intent===req.digest,'REQUEST_ID_ALREADY_BOUND');
  return row;
}
function state(db,p) {
  check(!db.prepare("SELECT 1 FROM orders WHERE height IS NULL OR status='REORG_PENDING'").get(),'PREVIOUS_PAYMENT_UNRESOLVED');
  const last=db.prepare('SELECT seq,txid,receipt,height,block_hash,status FROM orders ORDER BY seq DESC LIMIT 1').get();
  const approved=new Set(p.feeOutpoints);
  if (p.reuseChange && last && last.status!=='RETURN_CONFIRMED' && JSON.parse(last.receipt).change)
    approved.add(last.txid+':2');
  boundOwner(db,p);
  const used=db.prepare('SELECT 1 FROM used WHERE outpoint=? UNION ALL SELECT 1 FROM return_coins WHERE outpoint=?');
  return {head:last?.seq ?? 0,height:last?.height,hash:last?.block_hash,
    available:[...approved].filter(key=>!used.get(key,key))};
}

async function checkedGrant(reader,p,order) {
  const view=await settled(reader,p.indexer,p.agent,null);
  const grant=view.grants.find(g=>g.grantId===p.grantId);
  check(grant && grant.owner===p.owner.account && grant.assetId===p.assetId,'GRANT_NOT_FOUND_OR_MISMATCH');
  check(grant.status==='ACTIVE'||grant.status==='IMMATURE','GRANT_INACTIVE');
  const next=reader.head.height+1;
  check(grant.height<next && next<=grant.expiry,'GRANT_OUTSIDE_WINDOW');
  check(BigInt(grant.nextBlockLimit)>=BigInt(order.amount),'ALLOWANCE_OR_BALANCE_TOO_LOW');
  return {grant,stateHash:view.stateHash};
}

async function checkOrigin(reader,p,g) {
  const {chain}=await reader.observe(g.txid);
  check(chain.confirmed && chain.meetsStructuralChecks && chain.operation==='delegate' &&
    chain.grantId===g.grantId && chain.agent.address===p.agent.address &&
    chain.authorization.address===p.owner.address && chain.height===g.height &&
    chain.expiry===g.expiry && chain.cap===g.cap && chain.assetId===g.assetId,'GRANT_ORIGIN_MISMATCH');
}

export async function postOnce(fetcher,api,raw,expected) {
  // Even an HTTP error can arrive after a relay accepted the transaction.
  let body;
  try {
    const r=await fetcher(api+'/tx',{method:'POST',redirect:'error',credentials:'omit',
      headers:{'content-type':'text/plain'},body:raw,signal:AbortSignal.timeout(12000)});
    body=r.body?.getReader();
    if (r.status!==200 || !body || r.redirected) return false;
    let text='';
    while (true) {
      const {done,value}=await body.read();
      if(done) break;
      if (text.length+value.length>66) return false;
      text+=Buffer.from(value).toString('latin1');
    }
    return text.trim()===expected;
  } catch { return false; }
  finally { await body?.cancel().catch(()=>{}); }
}

// Recheck the existing transaction against today's policy and chain. No
// signing entry point is reachable from this function.
async function retryPayment(vault,readPolicy,row,reader,p) {
  const db=vault.db;
  const receipt=JSON.parse(row.receipt);
  const order={grantId:receipt.grantId,to:receipt.recipient,amount:receipt.amount,
    feeRate:receipt.feeRate,utxos:outpoints(receipt)};
  allowed(p,order);
  check(receipt.assetId===p.assetId,'ASSET_CHANGED');
  const fresh=await checkedGrant(reader,p,order);
  await checkOrigin(reader,p,fresh.grant);
  const approved=new Set(p.feeOutpoints);
  if(p.reuseChange) {
    const last=db.prepare('SELECT * FROM orders WHERE seq<? ORDER BY seq DESC LIMIT 1').get(row.seq);
    if(last && last.status!=='RETURN_CONFIRMED' && JSON.parse(last.receipt).change)
      approved.add(last.txid+':2');
  }
  const coins=await funding(reader,p,order,[...approved]);
  sameInputs(receipt,coins);
  await assertUnspent(reader,coins);
  check(await absent(reader,row.txid),'ORIGINAL_STILL_VISIBLE');
  check(isDeepStrictEqual(await checkedGrant(reader,p,order),fresh),'GRANT_CHANGED');
  await reader.finish();
  const raw=locked(db,()=>{
    samePolicy(vault,readPolicy,p);
    const latest=db.prepare('SELECT * FROM orders WHERE id=?').get(row.id);
    check(isDeepStrictEqual(row,latest) && (row.height===null || row.status==='REORG_PENDING'),'RECHECK_ORIGINAL');
    check(!db.prepare('SELECT 1 FROM owner_returns WHERE payment=?').get(row.id),'OWNER_RETURN_IN_PROGRESS');
    return reopen(vault,'pay',row,p);
  });
  const ok=await postOnce(reader.fetcher,p.btcApi,raw,row.txid);
  if(ok) db.prepare("UPDATE orders SET status='SUBMITTED' WHERE id=? AND height IS NULL").run(row.id);
  return {...known(db.prepare('SELECT * FROM orders WHERE id=?').get(row.id)),rebroadcast:ok?'ACKNOWLEDGED':'UNKNOWN'};
}

async function reconcile(vault,readPolicy,row,reader,p,retry) {
  const db=vault.db;
  check(row,'REQUEST_NOT_FOUND');
  const original=known(row);
  const r=original.receipt;
  try {
    await reader.start();
    // Preserve the original position while a displaced payment is unresolved.
    // A reorg can move multiple rows, even with one normal pending request.
    if (row.height!==null && row.status!=='REORG_PENDING' &&
        (row.height>reader.head.height || await reader.blockHash(row.height)!==row.block_hash)) {
      await settled(reader,p.indexer,p.agent,null);
      await reader.finish();
      row=locked(db,()=>{
        check(isDeepStrictEqual(row,db.prepare('SELECT * FROM orders WHERE id=?').get(row.id)),'RECHECK_ORIGINAL');
        db.prepare("UPDATE orders SET status='REORG_PENDING' WHERE id=?").run(row.id);
        return db.prepare('SELECT * FROM orders WHERE id=?').get(row.id);
      });
    }
    if (retry && (row.height===null || row.status==='REORG_PENDING') && await absent(reader,row.txid)) {
      return await retryPayment(vault,readPolicy,row,reader,p);
    }
    if (row.status==='RETURN_CONFIRMED' && row.height<=reader.head.height &&
        await reader.blockHash(row.height)===row.block_hash) return original;
    const {chain}=await reader.observe(row.txid);
    if(!chain.confirmed) return {status:'UNCONFIRMED',txid:row.txid,receipt:r,next:'RECHECK_ORIGINAL_TXID'};
    const receipt=await settled(reader,p.indexer,null,chain);
    await reader.finish();
    check(chain.meetsStructuralChecks && chain.operation==='transfer_for' && chain.grantId===r.grantId &&
      chain.authorization.address===r.agent && chain.recipients.length===1 &&
      chain.recipients[0].address===r.recipient && chain.recipients[0].amount===r.amount &&
      ['APPLIED','NO_OP'].includes(receipt.status) &&
      (receipt.status!=='APPLIED'||receipt.assetId===r.assetId),'UNRESOLVED_RECEIPT');
    // A new canonical block can change both the position and the effect.
    // Do not let a delayed read overwrite a newer reconciliation.
    if(row.status!=='REORG_PENDING' && row.height===chain.height && row.block_hash===chain.blockHash)
      check(row.status===receipt.status,'SAME_BLOCK_DIFFERENT_RESULT');
    locked(db,()=>{
      check(isDeepStrictEqual(row,db.prepare('SELECT * FROM orders WHERE id=?').get(row.id)),'RECHECK_ORIGINAL');
      db.prepare('UPDATE orders SET status=?,height=?,block_hash=? WHERE id=?')
        .run(receipt.status,chain.height,chain.blockHash,row.id);
      db.prepare("UPDATE owner_returns SET status='PAYMENT_CONFIRMED',height=?,block_hash=? WHERE payment=?")
        .run(chain.height,chain.blockHash,row.id);
    });
    return { ...known(db.prepare('SELECT * FROM orders WHERE id=?').get(row.id)),settled:receipt };
  } catch {
    return {status:'UNRESOLVED',txid:row.txid,receipt:r,next:'RECHECK_ORIGINAL_TXID'};
  }
}

// The network sees only public Bitcoin reads and one finalized transaction.
// The operator's policy is never supplied by a caller of the socket.
export function paymentService(vault, readPolicy, fetcher=fetch) {
  const db=vault.db;
  let busy=false;
  return async message=>{
    const req=request(message);
    check(!busy,'BUSY_RETRY_SAME_REQUEST');
    busy=true;
    try {
      const old=previous(db,req);
      if(old && req.action==='broadcast') return {...known(old),source:'LOCAL_JOURNAL'};
      const p=policy(readPolicy(),vault.agent);
      const reader=new BitcoinReader(p.btcApi,p.crossCheck,fetcher);
      if(req.action==='reconcile') return await reconcile(vault,readPolicy,old,reader,p,req.rebroadcast);

      const order=req.payment;
      allowed(p,order);
      const checkpoint=state(db,p);
      await reader.start();
      if(checkpoint.head) check(checkpoint.height<=reader.head.height &&
        await reader.blockHash(checkpoint.height)===checkpoint.hash,'REORG_REVIEW_REQUIRED');
      const fresh=await checkedGrant(reader,p,order);
      await checkOrigin(reader,p,fresh.grant);
      const draft=await build(reader,p,order,checkpoint.available);
      const receipt=summary(p,order,draft,fresh.grant,reader.head);
      await reader.finish();
      if (req.action==='preview') return {status:'PREVIEW',receipt};

      // Refresh before the irreversible boundary. No asynchronous code runs
      // while the SQLite write lock protects request ID and outpoint ownership.
      await assertUnspent(reader,draft.inputs);
      check(isDeepStrictEqual(await checkedGrant(reader,p,order),fresh),'GRANT_CHANGED');
      await reader.finish();
      let raw;
      db.exec('BEGIN IMMEDIATE');
      try {
        const prior=previous(db,req);
        if(prior) { db.exec('ROLLBACK');return {...known(prior),source:'LOCAL_JOURNAL'}; }
        samePolicy(vault,readPolicy,p);
        boundOwner(db,p,true);
        check(isDeepStrictEqual(state(db,p),checkpoint),'JOURNAL_CHANGED');
        for (const {txid,vout} of draft.inputs) {
          const outpoint=txid+':'+vout;
          check(checkpoint.available.includes(outpoint),'INPUT_NOT_APPROVED');
          db.prepare('INSERT INTO used VALUES (?,?)').run(outpoint,req.id);
        }
        db.prepare("INSERT INTO orders(id,intent,txid,receipt,status) VALUES (?,?,?,?,'BROADCAST_UNKNOWN')")
          .run(req.id,req.digest,draft.txid,JSON.stringify(receipt));
        raw=signChecked(vault,p,order,draft);
        vault.save('pay',previous(db,req),raw);
        db.exec('COMMIT');
      } catch (e) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw e;
      }
      // Commit before any external write. The ordinary pay path can only
      // replay the receipt. Explicit recovery uses the sealed bytes.
      const accepted=await postOnce(fetcher,p.btcApi,raw,draft.txid);
      try {
        if (accepted) db.prepare("UPDATE orders SET status='SUBMITTED' WHERE id=? AND height IS NULL").run(req.id);
        return known(previous(db,req));
      } catch {
        return {status:'BROADCAST_UNKNOWN',txid:draft.txid,next:'RECONCILE_ORIGINAL_TXID'};
      }
    } finally { busy=false; }
  };
}
