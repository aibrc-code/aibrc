import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addressInfo, check, hex32, ReadError } from './chain.mjs';
import { BitcoinReader, baseUrl } from './reader.mjs';
import { estimate } from './light.mjs';
import { sendPayment } from './socket.mjs';
import { settled } from './settlement.mjs';

const help = `AIBRC Agent Key tools (Bitcoin mainnet)
  status --agent ADDRESS [--light --owner ADDRESS]
  verify --txid TXID [--light] [--agent ADDRESS for revoke_all]
  Optional: --indexer http://127.0.0.1:8787 --btc-api HTTPS_URL --cross-check SECOND_HTTPS_URL
  pay --socket PATH --grant-id ID --to ADDRESS --amount TOKENS --fee-rate SAT_PER_VB
      [--utxo TXID:VOUT ...] [--broadcast --request-id STABLE_ID]
  reconcile --socket PATH --request-id STABLE_ID [--rebroadcast]
  pay previews by default. Only a local signer can sign. Never enter a secret here.
  A public API sees queried addresses, transactions and your network address.
  All token amounts except named display fields are integer base-unit strings.`;

export async function run(argv, fetcher=fetch) {
  const [command,...args]=argv;
  if(command==='pay'||command==='reconcile') {
    const options={socket:{type:'string'},'request-id':{type:'string'}};
    if(command==='reconcile') options.rebroadcast={type:'boolean'};
    if(command==='pay') Object.assign(options,{
      'grant-id':{type:'string'},to:{type:'string'},amount:{type:'string'},'fee-rate':{type:'string'},
      broadcast:{type:'boolean'},utxo:{type:'string',multiple:true},
    });
    const {values,tokens}=parseArgs({args,strict:true,tokens:true,options});
    const keys=new Set();
    for(const t of tokens){
      check(t.kind==='option' && (!keys.has(t.name)||t.name==='utxo') && t.value!=='','INVALID_ARGUMENTS');
      keys.add(t.name);
    }
    return sendPayment(command,values);
  }
  check(['status','verify'].includes(command),'EXPECTED_STATUS_OR_VERIFY');
  const {values:v,tokens}=parseArgs({args,tokens:true,strict:true,allowPositionals:false,
    options:{agent:{type:'string'},owner:{type:'string'},txid:{type:'string'},light:{type:'boolean'},
      indexer:{type:'string'},'btc-api':{type:'string'},'cross-check':{type:'string'}}});
  const keys=new Set();
  for(const t of tokens) {
    check(t.kind==='option' && !keys.has(t.name) && t.value!=='','INVALID_ARGUMENTS');
    keys.add(t.name);
  }
  const verify=command==='verify';
  check(verify ? (!v.owner && (!v.agent||v.light)) : (!v.txid && !!v.owner===!!v.light),'INVALID_ARGUMENTS');
  const txid=verify?hex32(v.txid):undefined;
  const agent=(!verify || v.agent)?addressInfo(v.agent):undefined;
  const owner=v.owner?addressInfo(v.owner):undefined;
  if (owner) check(agent.account!==owner.account,'SELF_GRANT');
  if (v.indexer) baseUrl(v.indexer,true);
  const reader=new BitcoinReader(v['btc-api'],v['cross-check'],fetcher);
  await reader.start();
  const tx=verify?(await reader.observe(txid)).chain:null;
  if (tx && v.agent) check(tx.operation==='revoke_all','AGENT_ONLY_FOR_REVOKE_ALL');
  const chain={network:'mainnet',tip:reader.head,sources:reader.sources.length,
    ...(tx ?? {agent:agent.address,utxos:await reader.coins(agent)})};
  const answer={chain};
  if (v.light) answer.estimate=await estimate(reader,owner,agent,tx);
  if (v.indexer) answer.settled=await settled(reader,v.indexer,agent,tx);
  else {
    answer.settled='UNKNOWN_WITHOUT_INDEXER';
    answer.notice='Use a synchronized AIBRC indexer to confirm grant validity, remaining allowance, owner balance and actual delivery.';
  }
  await reader.finish();
  return answer;
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const args=process.argv.slice(2);
  if (args.length===1 && args[0]==='--help') console.log(help);
  else try { console.log(JSON.stringify(await run(args),null,2)); }
  catch(e) {
    console.error(JSON.stringify({error:e instanceof ReadError?e.message:'INVALID_ARGUMENTS_OR_DATA'}));
    process.exitCode=1;
  }
}
