import { Transaction } from '@scure/btc-signer';
import { encodeAgentKeyInstruction, deriveInputSighashType, validateAuthorization } from '@aibrc/protocol';
import { decodeBitcoinTransaction } from '@aibrc/protocol/decoder';
import { estimateVsize, opReturnScript, serializeUnsignedTransaction, bytesToHex } from '../../sign/psbt.js';
import { formatTokens } from '../../sign/sign.js';
import { observed, instructionOf, check, addressInfo, money, network } from '../chain.mjs';
import { point, allowed } from './policy.mjs';

// These output amounts and indexes belong to this builder, never to the verifier.
const recipientSats = 546;
const minChange = 546;
const sequence = 0xffffffff;
const bytes = hex => Buffer.from(hex, 'hex');

export async function assertUnspent(reader, inputs) {
  for (const {txid,vout} of inputs) {
    const reply = await reader.read('/tx/'+txid+'/outspend/'+vout,4096);
    check(reply?.spent===false && reply.txid==null && reply.vin==null && reply.status==null,'FEE_INPUT_NOT_UNSPENT');
  }
}

// Explicit --utxo selects among approved coins, never outside the operator's set.
export async function funding(reader, p, order, available) {
  const list = order.utxos ?? available;
  check(list.every(k=>available.includes(k)),'UNAPPROVED_OR_USED_INPUT');
  const coins=[];
  for (const id of list) {
    const {txid,vout}=point(id);
    const prev=(await reader.raw(txid)).outputs[vout];
    check(prev?.scriptPubKeyHex===p.agent.scriptPubKey,'FEE_INPUT_ACCOUNT_MISMATCH');
    const value=money(Number(prev.valueSats));
    check(value>0,'EMPTY_INPUT');
    if (value<=1000 && !order.utxos) continue;
    check((await reader.position(txid)).confirmed,'FEE_INPUT_NOT_CONFIRMED');
    coins.push({txid,vout,value,scriptPubKeyHex:p.agent.scriptPubKey,sequence});
  }
  return coins;
}

export function plan(p, order, available) {
  allowed(p,order);
  const instruction = {operation:'transfer_for',network,grantId:order.grantId,authInputIndex:0,
    allocations:[{receiverOutputIndex:0,amount:BigInt(order.amount)}]};
  const outputs=[
    {value:recipientSats,scriptPubKeyHex:addressInfo(order.to).scriptPubKey},
    {value:0,scriptPubKeyHex:opReturnScript(encodeAgentKeyInstruction(instruction).toString('hex'))},
  ];
  const change={value:minChange,scriptPubKeyHex:p.agent.scriptPubKey};
  const inputs=[];
  let total=0;
  for (const coin of available) {
    inputs.push(coin);
    total=money(total+coin.value);
    if (order.utxos && inputs.length!==available.length) continue;
    const withChange=estimateVsize(inputs,[...outputs,change]);
    const left=total-recipientSats-withChange*order.feeRate;
    const withoutChange=estimateVsize(inputs,outputs);
    if (left<minChange && total<recipientSats+withoutChange*order.feeRate) continue;
    if (left>=minChange) outputs.push({...change,value:left});
    const maxVsize=outputs.length===3 ? withChange : withoutChange;
    const fee=total-outputs.reduce((n,o)=>n+o.value,0);
    check(fee>0 && fee<=p.maxFeeSats && fee<=maxVsize*p.maxFeeRate,'LOCAL_FEE_LIMIT');
    const unsigned=bytesToHex(serializeUnsignedTransaction({version:2,locktime:0,inputs,outputs}));
    const tx = decodeBitcoinTransaction(unsigned);
    const result={inputs,outputs,unsigned,txid:tx.txidDisplayBytes,fee,maxVsize};
    verifyPlan(p,order,result,tx,false);
    return result;
  }
  check(false,'INSUFFICIENT_APPROVED_BTC');
}

export async function build(reader,p,order,available) {
  const draft=plan(p,order,await funding(reader,p,order,available));
  await assertUnspent(reader,draft.inputs);
  return draft;
}

function verifyPlan(p,order,draft,tx,signed) {
  const ix=instructionOf(tx);
  const leg=ix.allocations?.[0];
  check(tx.strippedTransactionHex===draft.unsigned && tx.txidDisplayBytes===draft.txid &&
    tx.version===2 && tx.lockTime===0 && tx.hasWitness===signed &&
    ix.operation==='transfer_for' && ix.authInputIndex===0 && ix.grantId===p.grantId &&
    ix.allocations.length===1 && leg.receiverOutputIndex===0 && leg.amount===BigInt(order.amount),
    'PAYMENT_INSTRUCTION_MISMATCH');
  const out=tx.outputs;
  check((out.length===2 || out.length===3) && out[0].valueSats===BigInt(recipientSats) &&
    out[0].scriptPubKeyHex===addressInfo(order.to).scriptPubKey && out[1].valueSats===0n &&
    out[1].protocolPayloadHex!==null && (!out[2] || (out[2].valueSats>=BigInt(minChange) &&
    out[2].scriptPubKeyHex===p.agent.scriptPubKey)),'PAYMENT_OUTPUT_MISMATCH');
  check(tx.inputs.length===draft.inputs.length && tx.inputs.length>0,'PAYMENT_INPUT_MISMATCH');
  let inputSats=0n;
  for (const [i,vin] of tx.inputs.entries()) {
    const prev=draft.inputs[i];
    check(vin.txidDisplayBytes===prev.txid && vin.vout===prev.vout && vin.scriptSigHex==='' &&
      vin.sequence===sequence && prev.scriptPubKeyHex===p.agent.scriptPubKey,'PAYMENT_INPUT_MISMATCH');
    inputSats+=BigInt(prev.value);
    if (signed) {
      const sighashType=deriveInputSighashType(vin.witnessHex,prev.scriptPubKeyHex);
      check(validateAuthorization({sighashType,prevoutScriptPubKeyHex:prev.scriptPubKeyHex})==='VALID' &&
        (p.agent.scriptPubKey.startsWith('5120')?sighashType===0:sighashType===1),'PAYMENT_SIGNATURE_TYPE');
    }
  }
  const fee=inputSats-out.reduce((s,o)=>s+o.valueSats,0n);
  check(fee===BigInt(draft.fee) && fee>0n && fee<=BigInt(p.maxFeeSats),'PAYMENT_FEE_MISMATCH');
  if (signed) {
    const {chain}=observed(tx,ix,{confirmed:false,txIndex:null},draft.inputs.map(v=>v.scriptPubKeyHex));
    check(chain.meetsStructuralChecks && chain.authorization.address===p.agent.address &&
      tx.vsize<=draft.maxVsize && draft.fee<=tx.vsize*p.maxFeeRate,'FINAL_PAYMENT_CHECK_FAILED');
  }
}

export function signChecked(vault,p,order,draft) {
  allowed(p,order);
  check(vault.agent.address===p.agent.address,'KEY_ADDRESS_MISMATCH');
  verifyPlan(p,order,draft,decodeBitcoinTransaction(draft.unsigned),false);
  const raw=signDraft(vault,draft);
  verifyPlan(p,order,draft,decodeBitcoinTransaction(raw),true);
  return raw;
}

// Internal serializer for the two independently validated transaction shapes.
function signDraft(vault,draft) {
  const tx=new Transaction({version:2,lockTime:0,allowUnknownOutputs:true});
  for (const coin of draft.inputs) {
    tx.addInput({txid:coin.txid,index:coin.vout,sequence,
      ...(vault.type==='p2tr'?{tapInternalKey:vault.spend.tapInternalKey}:{}),
      witnessUtxo:{script:vault.spend.script,amount:BigInt(coin.value)}});
  }
  for (const out of draft.outputs) tx.addOutput({amount:BigInt(out.value),script:bytes(out.scriptPubKeyHex)});
  check(tx.id===draft.txid && tx.fee===BigInt(draft.fee),'UNSIGNED_MISMATCH');
  vault.sign(tx);
  return bytesToHex(tx.extract());
}

export function summary(p,order,draft,grant,tip) {
  const change=draft.outputs[2];
  return {txid:draft.txid,agent:p.agent.address,grantId:p.grantId,assetId:p.assetId,
    recipient:order.to,amount:order.amount,tokens:formatTokens(BigInt(order.amount)),recipientSats,
    feeRate:order.feeRate,feeSats:draft.fee,maxVsize:draft.maxVsize,
    inputs:draft.inputs.map(({txid,vout,value})=>({txid,vout,sats:value})),
    change:change?{address:p.agent.address,sats:change.value,vout:2}:null,
    tip:tip.height,expiry:grant.expiry,nextBlockLimit:grant.nextBlockLimit,
    warning:grant.expiry-tip.height<=2?'NEAR_EXPIRY_FEE_CAN_BE_SPENT_WITHOUT_PAYMENT':null};
}

// Owner command only. There is no caller-supplied destination, OP_RETURN,
// token instruction, or change output. The entire selected value less the
// bounded miner fee goes back to the preconfigured owner script.
export function returnPlan(p,inputs,feeRate) {
  check(inputs.length && feeRate>0 && feeRate<=p.maxFeeRate,'RETURN_FEE_RATE');
  const total=money(inputs.reduce((sum,input)=>sum+input.value,0));
  const outputs=[{value:0,scriptPubKeyHex:p.owner.scriptPubKey}];
  const maxVsize=estimateVsize(inputs,outputs);
  const fee=money(maxVsize*feeRate);
  check(fee>0 && fee<=p.maxFeeSats && total-fee>=minChange,'RETURN_FEE_OR_DUST');
  outputs[0].value=total-fee;
  const unsigned=bytesToHex(serializeUnsignedTransaction({version:2,locktime:0,inputs,outputs}));
  const txid=decodeBitcoinTransaction(unsigned).txidDisplayBytes;
  return {inputs,outputs,maxVsize,fee,unsigned,txid};
}

export function signReturn(vault,p,draft) {
  check(vault.agent.address===p.agent.address,'KEY_ADDRESS_MISMATCH');
  const raw=signDraft(vault,draft);
  const tx=decodeBitcoinTransaction(raw);
  check(tx.hasWitness && tx.strippedTransactionHex===draft.unsigned && tx.txidDisplayBytes===draft.txid &&
    tx.outputs.length===1 && tx.outputs[0].scriptPubKeyHex===p.owner.scriptPubKey &&
    tx.protocol.recognizedMarkerCount===0 && draft.inputs.length===tx.inputs.length &&
    tx.inputs.every((i,n)=>i.txidDisplayBytes===draft.inputs[n].txid && i.vout===draft.inputs[n].vout &&
      draft.inputs[n].scriptPubKeyHex===p.agent.scriptPubKey &&
      deriveInputSighashType(i.witnessHex,p.agent.scriptPubKey)===(vault.type==='p2tr'?0:1)) &&
    draft.fee<=tx.vsize*p.maxFeeRate && draft.fee<=p.maxFeeSats &&
    draft.inputs.reduce((n,x)=>n+BigInt(x.value),0n)===tx.outputs[0].valueSats+BigInt(draft.fee),
    'RETURN_CHECK_FAILED');
  return raw;
}
