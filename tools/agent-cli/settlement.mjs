// A local index is a distinct source. Keep the chain observations even if
// the operator did not elect to run an indexer.
import { MAX_U128, deriveGrantId } from '@aibrc/protocol';
import { check, hex32, uint, network, fingerprint, rulesHash, since, addressInfo } from './chain.mjs';
import { baseUrl, get } from './reader.mjs';

function quantity(s) {
  check(typeof s==='string' && /^(0|[1-9][0-9]{0,38})$/.test(s) && BigInt(s)<=MAX_U128,'INVALID_QUANTITY');
  return s;
}

function validateContext(context,tip) {
  check(context?.network==='mainnet' && context.status==='READY' &&
    context.activationRecordSha256===fingerprint && context.agentKeyRulesSha256===rulesHash &&
    context.canonicalTip?.height===tip.height &&
    context.canonicalTip.hash===tip.hash && tip.height>=since, 'INDEXER_NOT_AT_SAME_TIP_OR_RULES');
  return hex32(context.stateHash);
}

async function allGrants(read,account,tip) {
  const grants=[], seen=new Set();
  let cursor=null;
  do {
    const page=await read('/agent-grants/'+account+(cursor?'?cursor='+cursor:''));
    check(page?.agent===account && Array.isArray(page.grants) && page.grants.length<=50);
    for (const g of page.grants) {
      const owner=hex32(g.owner), assetId=hex32(g.assetId), txid=hex32(g.txid);
      const grantId=deriveGrantId(network,txid,owner,assetId);
      check(grantId===g.grantId && !seen.has(grantId) && owner!==account,'INDEXER_GRANT_MISMATCH');
      seen.add(grantId);
      const height=uint(g.height,tip.height),expiry=uint(g.expiry);
      const cap=quantity(g.cap), remaining=quantity(g.remaining);
      check(height>=since && expiry>height && BigInt(remaining)>0n && BigInt(remaining)<=BigInt(cap));
      check(g.status==='OLD_EPOCH' || g.status===(height===tip.height?'IMMATURE':
        tip.height>expiry?'EXPIRED':'ACTIVE'),'INDEXER_GRANT_STATUS_MISMATCH');
      const ownerBalance=quantity(g.ownerBalance), nextBlockLimit=quantity(g.nextBlockLimit);
      const available=BigInt(remaining)<BigInt(ownerBalance)?remaining:ownerBalance;
      const canUse=g.status!=='OLD_EPOCH' && tip.height+1<=expiry;
      check(nextBlockLimit===(canUse?available:'0'),'INDEXER_LIMIT_MISMATCH');
      grants.push({grantId,owner,assetId,txid,height,expiry,cap,remaining,ownerBalance,nextBlockLimit,status:g.status});
    }
    cursor=page.nextCursor;
    check(cursor===null || (typeof cursor==='string' && /^[A-Za-z0-9_-]{1,1024}$/.test(cursor)
      && page.grants.length>0 && grants.length<5000),'INDEXER_INCOMPLETE_PAGE');
  } while (cursor);
  return {grants};
}

async function receipt(read,c) {
  const r=await read('/agent-transaction/'+c.txid);
  check(['APPLIED','NO_OP','UNKNOWN'].includes(r?.status));
  if (r.status==='UNKNOWN') {
    check(r.position===null && r.effect===null && r.allocations===null && r.actualSpent===null &&
      r.remainingBefore===null && r.remainingAfter===null && r.failureReason===null);
    return {status:'UNKNOWN',effect:null,remainingBefore:null,remainingAfter:null,actualSpent:null,failureReason:null};
  }
  check(c.confirmed && r.position?.txid===c.txid && r.position.height===c.height &&
    r.position.blockHash===c.blockHash && r.position.txIndex===c.txIndex,'INDEXER_POSITION_MISMATCH');
  const applied=r.status==='APPLIED';
  const effects={delegate:['CREATED','REPLACED'],transfer_for:['SPENT','EXHAUSTED'],
    revoke:['REVOKED','CLEANED'],revoke_all:['INVALIDATED_ALL'],transfer:[null]};
  check(applied ? c.meetsStructuralChecks && effects[c.operation].includes(r.effect) && r.failureReason===null :
    (r.effect===null || r.effect==='NO_OP') && typeof r.failureReason==='string' &&
    /^[A-Z_0-9]{1,80}$/.test(r.failureReason) && r.failureReason!=='VALID','INDEXER_EFFECT_MISMATCH');
  check(r.operation===(c.operation==='transfer'?null:c.operation) || (!applied && r.operation===null));
  if (r.grantId!==null || (applied && c.grantId)) check(r.grantId===c.grantId,'INDEXER_GRANT_MISMATCH');
  if (applied && ['delegate','transfer','transfer_for'].includes(c.operation)) hex32(r.assetId);
  if (r.assetId!==null) hex32(r.assetId);
  if (applied && c.operation==='delegate') check(c.assetId===r.assetId && c.cap===r.remainingAfter);
  if (applied && c.operation!=='transfer') check(r.actualSpent!==null);
  if (applied && ['revoke','revoke_all'].includes(c.operation)) check(r.remainingAfter===null);
  const remainingBefore=r.remainingBefore===null?null:quantity(r.remainingBefore);
  const remainingAfter=r.remainingAfter===null?null:quantity(r.remainingAfter);
  const actualSpent=r.actualSpent===null?null:quantity(r.actualSpent);
  if (applied && c.operation==='transfer_for') {
    check(remainingBefore!==null && remainingAfter!==null && actualSpent!==null &&
      BigInt(remainingBefore)-BigInt(remainingAfter)===BigInt(actualSpent) &&
      BigInt(actualSpent)===c.recipients.reduce((n,leg)=>n+BigInt(leg.amount),0n) &&
      (r.effect==='EXHAUSTED')===(remainingAfter==='0'),'INDEXER_AMOUNT_MISMATCH');
  } else check(actualSpent===null || actualSpent==='0','INDEXER_AMOUNT_MISMATCH');
  if (applied && c.operation==='transfer') {
    check(r.assetLocator?.blockHeight===c.assetLocator.blockHeight &&
      r.assetLocator.txIndex===c.assetLocator.txIndex,'INDEXER_LOCATOR_MISMATCH');
  }
  if (applied && c.recipients.length) {
    check(Array.isArray(r.allocations) && r.allocations.length===c.recipients.length &&
      c.recipients.every((leg,i)=>r.allocations[i]?.amount===leg.amount &&
        r.allocations[i].receiverAccount===addressInfo(leg.address).account),'INDEXER_RECIPIENT_MISMATCH');
  } else check(r.allocations===null);
  return {status:r.status,assetId:r.assetId,grantId:r.grantId,effect:r.effect,remainingBefore,
    remainingAfter,actualSpent,failureReason:r.failureReason};
}

export async function settled(reader, url, agent, tx) {
  const index=baseUrl(url,true);
  let stateHash;
  async function read(path) {
    const data=await get(reader.fetcher,index+path);
    const hash=validateContext(data?.context,reader.head);
    check(!stateHash || stateHash===hash,'INDEXER_SNAPSHOT_CHANGED');
    stateHash=hash;
    return data.result;
  }
  const result=tx ? await receipt(read,tx) : await allGrants(read,agent.account,reader.head);
  return {...result,height:reader.head.height,blockHash:reader.head.hash,stateHash};
}
