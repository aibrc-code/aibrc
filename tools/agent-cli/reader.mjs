import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { decodeBitcoinTransaction } from '@aibrc/protocol/decoder';
import { AGENT_KEY_WIRE_VERSION } from '@aibrc/protocol';
import { ReadError, check, hex32, uint, money, genesis, since, observed, instructionOf } from './chain.mjs';

export const DEFAULT_API = 'https://mempool.space/api';
const TX_MAX = 8_000_000;
const PAGE = 25;
export const MAX_PAGES = 10;

export function baseUrl(text, local = false) {
  let url;
  try { url = new URL(text); } catch { throw new ReadError('INVALID_API_URL'); }
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  check(!url.username && !url.password && !url.search && !url.hash &&
    (!local || loopback) && (url.protocol === 'https:' || (loopback && url.protocol === 'http:')), 'INVALID_API_URL');
  return url.href.replace(/\/+$/, '');
}

// Bound both decompressed response size and total time, including the body.
// Only locally chosen endpoints and validated hashes/addresses enter URLs.
export async function get(fetcher, url, max = 1024 * 1024, json = true) {
  const signal = AbortSignal.timeout(12000);
  let reader;
  try {
    const r = await fetcher(url, { method: 'GET', redirect: 'error', credentials: 'omit', signal });
    reader = r.body?.getReader();
    check(r.status !== 429, 'RATE_LIMITED');
    check(r.status === 200 && reader && !r.redirected, 'SOURCE_UNAVAILABLE');
    const data = [];
    let size = 0;
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.length;
      check(size <= max, 'RESPONSE_TOO_LARGE');
      data.push(value);
    }
    const text = new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(data));
    return json ? JSON.parse(text) : text.trim();
  } catch (e) {
    if (e instanceof ReadError) throw e;
    throw new ReadError(signal.aborted || e.name === 'TimeoutError' ? 'SOURCE_TIMEOUT' : 'BAD_SOURCE_RESPONSE');
  } finally { await reader?.cancel().catch(()=>{}); }
}
const digest = b => createHash('sha256').update(b).digest();
const hash = b => digest(digest(b));
const reverse = hex => Buffer.from(hex,'hex').reverse();

function proofPosition(txid, proof, headerHex, height, blockHash) {
  check(proof?.block_height === height && Array.isArray(proof.merkle) && proof.merkle.length <= 32 &&
    /^[0-9a-f]{160}$/.test(headerHex), 'INVALID_PROOF');
  const header = Buffer.from(headerHex,'hex');
  check(hash(header).reverse().toString('hex') === blockHash,'HEADER_MISMATCH');
  let node = reverse(txid), pos = uint(proof.pos);
  for (const sibling of proof.merkle) {
    const other = reverse(hex32(sibling));
    node = hash(Buffer.concat(pos % 2 ? [other,node] : [node,other]));
    pos = Math.floor(pos/2);
  }
  check(pos === 0 && node.equals(header.subarray(36,68)), 'MERKLE_PROOF_MISMATCH');
  return proof.pos;
}
function rawTx(txid, raw) {
  check(raw.length % 2 === 0 && /^[0-9a-f]+$/.test(raw) && !/^.{8}00(?!01)/.test(raw), 'BAD_TX_HEX');
  let tx;
  try { tx=decodeBitcoinTransaction(raw); } catch { throw new ReadError('BAD_TX_HEX'); }
  check(tx.txidDisplayBytes === txid && tx.weight <= 4_000_000 && tx.inputs.length && tx.outputs.length,
    'TX_ID_OR_SHAPE_MISMATCH');
  check(tx.outputs.reduce((s,o) => s+o.valueSats,0n) <= 2100000000000000n);
  check(new Set(tx.inputs.map(v => v.txidDisplayBytes+':'+v.vout)).size === tx.inputs.length);
  return tx;
}

export class BitcoinReader {
  constructor(url, crossCheck, fetcher) {
    this.fetcher = fetcher;
    this.sources = [baseUrl(url ?? DEFAULT_API)];
    if (crossCheck) {
      const other = baseUrl(crossCheck);
      check(this.sources[0] !== other, 'DISTINCT_SOURCES_REQUIRED');
      this.sources.push(other);
    }
    this.cache = new Map();
    this.bytes = 0;
    this.requests = 0;
  }

  async read(path, max, json = true, normalize = x => x) {
    check(++this.requests <= 5000, 'READ_BUDGET_EXCEEDED');
    const values = await Promise.all(this.sources.map(async root =>
      normalize(await get(this.fetcher,root+path,max,json))));
    check(values.length === 1 || isDeepStrictEqual(...values), 'SOURCE_DISAGREEMENT');
    return values[0];
  }

  async tip() {
    const raw = await this.read('/blocks/tip/height', 16, false);
    check(/^(0|[1-9]\d{0,8})$/.test(raw),'BAD_TIP_HEIGHT');
    const height = uint(Number(raw),499999999);
    return {height, hash:await this.blockHash(height)};
  }

  blockHash(height) { return this.read('/block-height/'+uint(height), 66, false, hex32); }
  async start() {
    check(await this.blockHash(0) === genesis, 'WRONG_NETWORK');
    this.head = await this.tip();
  }
  async finish() { check(isDeepStrictEqual(await this.tip(),this.head),'TIP_CHANGED_RETRY'); }

  async raw(txid) {
    hex32(txid);
    if (!this.cache.has(txid)) {
      const raw = await this.read('/tx/'+txid+'/hex',TX_MAX+2,false);
      this.bytes += raw.length;
      check(this.bytes <= 64_000_000, 'READ_BUDGET_EXCEEDED');
      this.cache.set(txid,rawTx(txid,raw));
    }
    return this.cache.get(txid);
  }

  status(s) {
    check(typeof s?.confirmed === 'boolean');
    if (!s.confirmed) {
      check(s.block_height == null && s.block_hash == null);
      return {confirmed:false,height:null,blockHash:null,confirmations:0};
    }
    const height=uint(s.block_height,this.head.height);
    return {confirmed:true,height,blockHash:hex32(s.block_hash),confirmations:this.head.height-height+1};
  }

  async position(txid) {
    const state = await this.read('/tx/'+hex32(txid)+'/status',4096,true,s=>this.status(s));
    if (!state.confirmed) return {...state,txIndex:null};
    check(await this.blockHash(state.height) === state.blockHash,'NON_CANONICAL_BLOCK');
    const proof = await this.read('/tx/'+txid+'/merkle-proof',8192);
    const header = await this.read('/block/'+state.blockHash+'/header',162,false);
    return {...state,txIndex:proofPosition(txid,proof,header,state.height,state.blockHash)};
  }

  async observe(txid, historyStatus) {
    const tx = await this.raw(txid);
    const instruction = instructionOf(tx);
    const pos = await this.position(txid);
    if (historyStatus) check(historyStatus.confirmed && pos.height === historyStatus.height &&
      pos.blockHash === historyStatus.blockHash,'HISTORY_MISMATCH');
    const scripts = [];
    let funds = 0n;
    for (const input of tx.inputs) {
      const parent = await this.raw(input.txidDisplayBytes);
      const out = parent.outputs[input.vout];
      check(out,'MISSING_PREVOUT');
      scripts.push(out.scriptPubKeyHex);
      funds += out.valueSats;
    }
    check(funds <= 2100000000000000n && funds >= tx.outputs.reduce((s,o)=>s+o.valueSats,0n),'INVALID_INPUT_TOTAL');
    return observed(tx,instruction,pos,scripts);
  }

  async coins(person) {
    const list = await this.read('/address/'+person.address+'/utxo',4_000_000,true,rows=>{
      check(Array.isArray(rows));
      const ids = new Set(), result=[];
      for (const row of rows) {
        const txid=hex32(row?.txid), vout=uint(row.vout), sats=money(row.value);
        check(!ids.has(txid+':'+vout),'DUPLICATE_OUTPOINT');
        ids.add(txid+':'+vout);
        const pos=this.status(row.status);
        if (pos.confirmed) result.push({txid,vout,sats,height:pos.height,blockHash:pos.blockHash});
      }
      return result.sort((a,b)=>a.txid.localeCompare(b.txid)||a.vout-b.vout);
    });
    const positions=new Map();
    for (const coin of list) {
      const out=(await this.raw(coin.txid)).outputs[coin.vout];
      check(out && out.valueSats === BigInt(coin.sats) && out.scriptPubKeyHex === person.scriptPubKey,'UTXO_MISMATCH');
      if (!positions.has(coin.txid)) positions.set(coin.txid,await this.position(coin.txid));
      const pos=positions.get(coin.txid);
      check(pos.height === coin.height && pos.blockHash === coin.blockHash,'UTXO_BLOCK_MISMATCH');
    }
    return list;
  }

  async history(person) {
    const url='/address/'+person.address;
    const count = await this.read(url,8192,true,s=>uint(s?.chain_stats?.tx_count, Number.MAX_SAFE_INTEGER));
    if (count>PAGE*MAX_PAGES) throw new ReadError('HISTORY_LIMIT');
    const entries = new Map();
    let last='', height=this.head.height;
    while (entries.size<count) {
      const rows=await this.read(url+'/txs/chain'+last,16_000_000,true,page=>{
        check(Array.isArray(page) && page.length<=PAGE,'INVALID_HISTORY_PAGE');
        return page.map(t=>({txid:hex32(t?.txid),...this.status(t.status)}));
      });
      if (rows.length!==Math.min(PAGE,count-entries.size)) throw new ReadError('INCOMPLETE_HISTORY');
      for (const row of rows) {
        check(row.confirmed && row.height<=height && !entries.has(row.txid),'HISTORY_MISMATCH');
        entries.set(row.txid,row);
        height=row.height;last='/'+row.txid;
      }
    }
    const events=[];
    for (const row of entries.values()) {
      if (row.height<since) continue;
      const tx=await this.raw(row.txid);
      // Only a single well-formed V2 marker can affect an Agent Key.
      if (tx.protocol.recognizedMarkerCount !== 1 || !tx.protocolPayloadsHex.length) continue;
      const payload=tx.protocolPayloadsHex[0];
      if (parseInt(payload.slice(8,10),16)!==AGENT_KEY_WIRE_VERSION || payload.slice(10,12)!=='00') continue;
      let item;
      try { item=await this.observe(row.txid,row); }
      catch (err) {
        if (err instanceof ReadError && err.message==='UNSUPPORTED_OR_INVALID_INSTRUCTION') continue;
        throw err;
      }
      check(item.indexed.inputs.some(i=>i.prevoutScriptPubKeyHex===person.scriptPubKey) ||
        tx.outputs.some(o=>o.scriptPubKeyHex===person.scriptPubKey),'UNRELATED_HISTORY_ROW');
      events.push(item);
    }
    return events;
  }
}
