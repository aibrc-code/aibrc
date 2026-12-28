import { createHash } from 'node:crypto';
import { parseTokenAmount } from '../../sign/sign.js';
import { check, uint, money, hex32, addressInfo, ReadError } from '../chain.mjs';
import { baseUrl, DEFAULT_API } from '../reader.mjs';

export const sha = data => createHash('sha256').update(data).digest('hex');

function fields(value,names) {
  check(value && Object.getPrototypeOf(value)===Object.prototype &&
    Object.keys(value).every(k=>names.includes(k)), 'UNEXPECTED_FIELD');
}
function tokens(value) {
  try { return parseTokenAmount(value); } catch { throw new ReadError('INVALID_TOKEN_AMOUNT'); }
}
export function point(value) {
  check(typeof value==='string' && /^[0-9a-f]{64}:(0|[1-9][0-9]{0,9})$/.test(value),'INVALID_OUTPOINT');
  const [txid,vout]=value.split(':');
  return {txid,vout:uint(Number(vout))};
}
function list(values,validate) {
  check(Array.isArray(values) && values.length>0 && values.length<=256,'INVALID_LIST');
  const out=values.map(validate);
  check(new Set(out).size===out.length,'DUPLICATE_ENTRY');
  return out;
}
export const points=values=>list(values,v=>{point(v);return v;});

export function policy(raw,agent) {
  fields(raw,['agent','grantId','assetId','owner','recipients','maxAmount','feeOutpoints',
    'maxFeeRate','maxFeeSats','reuseChange','btcApi','crossCheck','indexer']);
  check(addressInfo(raw.agent).address===agent.address,'KEY_ADDRESS_MISMATCH');
  const owner=addressInfo(raw.owner);
  check(owner.account!==agent.account,'SELF_GRANT');
  const maxFeeRate=uint(raw.maxFeeRate ?? 50),maxFeeSats=money(raw.maxFeeSats ?? 10000);
  check(maxFeeRate && maxFeeSats && (raw.reuseChange===undefined || typeof raw.reuseChange==='boolean'),'INVALID_POLICY');
  // Only the operator chooses sources. Never accept URLs over the agent socket.
  const btcApi=baseUrl(raw.btcApi ?? DEFAULT_API);
  const crossCheck=raw.crossCheck===undefined?undefined:baseUrl(raw.crossCheck);
  for (const src of [btcApi,crossCheck].filter(Boolean)) {
    check(!/(^|\.)aibtc\.(io|bot)\.?$/i.test(new URL(src).hostname),'BITCOIN_SOURCE_REQUIRED');
  }
  return {owner,agent,grantId:hex32(raw.grantId),assetId:hex32(raw.assetId),
    recipients:list(raw.recipients,a=>addressInfo(a).address),maxAmount:tokens(raw.maxAmount),
    feeOutpoints:points(raw.feeOutpoints),reuseChange:raw.reuseChange===true,maxFeeRate,maxFeeSats,
    btcApi,crossCheck,indexer:baseUrl(raw.indexer ?? 'http://127.0.0.1:8787',true)};
}

export function request(raw) {
  const {action,id}=raw;
  check(action==='preview'||action==='broadcast'||action==='reconcile','INVALID_ACTION');
  if (action!=='preview') check(typeof id==='string' && /^[a-zA-Z0-9._-]{1,96}$/.test(id),'REQUEST_ID_REQUIRED');
  if (action==='reconcile') {
    fields(raw,['action','id','rebroadcast']);
    check(raw.rebroadcast===undefined || typeof raw.rebroadcast==='boolean','INVALID_ARGUMENTS');
    return {action,id,rebroadcast:raw.rebroadcast===true};
  }
  fields(raw,['action','id','grantId','to','amount','feeRate','utxos']);
  check(typeof raw.feeRate==='string' && /^[1-9][0-9]{0,8}$/.test(raw.feeRate),'INVALID_FEE_RATE');
  const payment={grantId:hex32(raw.grantId),to:addressInfo(raw.to).address,
    amount:String(tokens(raw.amount)),feeRate:Number(raw.feeRate),utxos:raw.utxos===undefined?null:points(raw.utxos)};
  return {action,id,payment,digest:sha(JSON.stringify(payment))};
}

export function allowed(p,order) {
  check(order.grantId===p.grantId,'GRANT_NOT_APPROVED');
  check(p.recipients.includes(order.to),'RECIPIENT_NOT_APPROVED');
  check(BigInt(order.amount)<=p.maxAmount,'LOCAL_AMOUNT_LIMIT');
  check(order.feeRate<=p.maxFeeRate,'LOCAL_RATE_LIMIT');
}
