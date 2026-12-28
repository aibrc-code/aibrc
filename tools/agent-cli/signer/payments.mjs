import { isDeepStrictEqual } from 'node:util';
import { BitcoinReader } from '../reader.mjs';
import { settled } from '../settlement.mjs';
import { check } from '../chain.mjs';
import { policy, request, allowed } from './policy.mjs';
import { build, assertUnspent, signChecked, summary } from './transaction.mjs';

function known(row) {
  const receipt=JSON.parse(row.receipt);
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
  check(!db.prepare('SELECT 1 FROM orders WHERE height IS NULL').get(),'PREVIOUS_PAYMENT_UNRESOLVED');
  const last=db.prepare('SELECT seq,txid,receipt,height,block_hash FROM orders ORDER BY seq DESC LIMIT 1').get();
  const approved=new Set(p.feeOutpoints);
  if (p.reuseChange && last && JSON.parse(last.receipt).change)
    approved.add(last.txid+':2');
  const used=db.prepare('SELECT 1 FROM used WHERE outpoint=?');
  return {head:last?.seq ?? 0,height:last?.height,hash:last?.block_hash,
    available:[...approved].filter(key=>!used.get(key))};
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

async function postOnce(fetcher,api,raw,expected) {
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

async function reconcile(db,row,reader,p) {
  check(row,'REQUEST_NOT_FOUND');
  const original=known(row);
  const r=original.receipt;
  try {
    await reader.start();
    const {chain}=await reader.observe(row.txid);
    if(!chain.confirmed) return {...original,status:'UNCONFIRMED',next:'RECHECK_ORIGINAL_TXID'};
    const receipt=await settled(reader,p.indexer,null,chain);
    await reader.finish();
    check(chain.meetsStructuralChecks && chain.operation==='transfer_for' && chain.grantId===r.grantId &&
      chain.authorization.address===r.agent && chain.recipients.length===1 &&
      chain.recipients[0].address===r.recipient && chain.recipients[0].amount===r.amount &&
      ['APPLIED','NO_OP'].includes(receipt.status) &&
      (receipt.status!=='APPLIED'||receipt.assetId===r.assetId),'UNRESOLVED_RECEIPT');
    if (row.height!==null) {
      check(row.height===chain.height && row.block_hash===chain.blockHash &&
        row.status===receipt.status,'REORG_REVIEW_REQUIRED');
    } else {
      check(db.prepare('UPDATE orders SET status=?,height=?,block_hash=? WHERE id=? AND height IS NULL')
        .run(receipt.status,chain.height,chain.blockHash,row.id).changes===1,'RECHECK_ORIGINAL');
    }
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
      if(req.action==='reconcile') return await reconcile(db,old,reader,p);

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
        check(isDeepStrictEqual(policy(readPolicy(),vault.agent),p),'POLICY_CHANGED');
        check(isDeepStrictEqual(state(db,p),checkpoint),'JOURNAL_CHANGED');
        for (const {txid,vout} of draft.inputs) {
          const outpoint=txid+':'+vout;
          check(checkpoint.available.includes(outpoint),'INPUT_NOT_APPROVED');
          db.prepare('INSERT INTO used VALUES (?,?)').run(outpoint,req.id);
        }
        db.prepare("INSERT INTO orders(id,intent,txid,receipt,status) VALUES (?,?,?,?,'BROADCAST_UNKNOWN')")
          .run(req.id,req.digest,draft.txid,JSON.stringify(receipt));
        raw=signChecked(vault,p,order,draft);
        db.exec('COMMIT');
      } catch (e) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw e;
      }
      // A crash at any point from here leaves an original TXID and locked
      // inputs. A retry reads the journal; it cannot issue another POST.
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
