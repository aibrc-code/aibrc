// Bitcoin evidence only. Never build, sign or submit a payment.
import {
  NetworkId, AGENT_KEY_WIRE_VERSION, MAX_U128, classifyScriptPubKey, deriveAccountKey,
  deriveInputSighashType, validateAuthorization, decodeTransfer, decodeAgentKeyInstruction,
  deriveGrantId, extractAibrcPayloadsFromOutputs,
} from '@aibrc/protocol';
import { decodeAddress, formatTokens } from '../sign/sign.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export class ReadError extends Error {}
export function check(ok, code = 'INVALID_EVIDENCE') {
  if (!ok) throw new ReadError(code);
}
export function hex32(value) {
  check(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value));
  return value;
}
export function uint(n, limit = 0xffffffff) {
  check(Number.isSafeInteger(n) && n >= 0 && n <= limit);
  return n;
}
export const network = NetworkId.MAINNET;
const record = readFileSync(new URL('../../config/aibrc-activation.json', import.meta.url));
export const fingerprint = createHash('sha256').update(record).digest('hex');
// Use the same release pin as the indexer build. Even light mode must not
// silently adopt a changed local activation file.
const guide = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
const pin = /Its SHA-256 is `([0-9a-f]{64})`/.exec(guide.split('## Activation context')[1] ?? '')?.[1];
check(fingerprint === pin, 'INVALID_ACTIVATION');
const activation = JSON.parse(record);
check(activation.network === 'mainnet' && uint(activation.k1, 499999999) >= 2, 'INVALID_ACTIVATION');
export const since = activation.k1;
export const rulesHash = hex32(activation.agentKeyRulesSha256);
export const genesis = '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f';
export const money = v => uint(v, 2100000000000000);

export function addressInfo(address) {
  try {
    const result = decodeAddress(address);
    return { ...result, account: deriveAccountKey(result.scriptPubKey) };
  } catch { throw new ReadError('EXPECTED_MAINNET_P2TR_OR_P2WPKH'); }
}

// Encode only the two supported native witness programs. Round-trip with the
// independent address decoder already used by the repository's transfer page.
export function addressOf(script) {
  const kind = classifyScriptPubKey(script);
  if (kind === 'UNSUPPORTED') return null;
  const version = kind === 'P2TR' ? 1 : 0;
  const bits = [...Buffer.from(script.slice(4), 'hex')].map(n => n.toString(2).padStart(8, '0')).join('');
  const data = [version];
  for (let i = 0; i < bits.length; i += 5) data.push(parseInt(bits.slice(i, i+5).padEnd(5, '0'), 2));
  const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let checksum = 1;
  for (const v of [3, 3, 0, 2, 3, ...data, 0, 0, 0, 0, 0, 0]) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) if ((top >>> i) & 1) checksum ^= generators[i];
  }
  checksum ^= version ? 0x2bc830a3 : 1;
  for (let i = 5; i >= 0; i--) data.push((checksum >>> (5*i)) & 31);
  const address = 'bc1' + data.map(x => 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'[x]).join('');
  check(addressInfo(address).scriptPubKey === script, 'ADDRESS_ROUNDTRIP');
  return address;
}

export function instructionOf(tx) {
  const info = extractAibrcPayloadsFromOutputs(tx.outputs);
  check(info.recognizedMarkerCount === 1 && info.validMarkerCount === 1, 'SINGLE_VALID_MARKER_REQUIRED');
  const payload = info.payloads[0];
  let instruction;
  try {
    instruction = payload[4] === AGENT_KEY_WIRE_VERSION
      ? decodeAgentKeyInstruction(payload)
      : { ...decodeTransfer(payload), operation: 'transfer' };
  } catch { throw new ReadError('UNSUPPORTED_OR_INVALID_INSTRUCTION'); }
  check(instruction.network === network, 'WRONG_NETWORK');
  return instruction;
}

export function observed(tx, instruction, position, prevouts) {
  const inputs = tx.inputs.map((input, i) => ({
    prevoutScriptPubKeyHex: prevouts[i],
    sighashType: deriveInputSighashType(input.witnessHex, prevouts[i]),
  }));
  const { operation, authInputIndex } = instruction;
  const input = inputs[authInputIndex], script = input?.prevoutScriptPubKeyHex;
  const address = script ? addressOf(script) : null;
  const authReason = validateAuthorization(input);
  const sameScript = ['delegate','revoke','revoke_all'].includes(operation)
    ? !!input && prevouts.every(p => p === script) : null;
  function output(vout) {
    const out = tx.outputs[vout];
    return { vout, address: out ? addressOf(out.scriptPubKeyHex) : null, sats: out ? Number(out.valueSats) : null };
  }
  const agent = operation === 'delegate' ? output(instruction.agentOutputIndex) : null;
  const grantId = agent && address
    ? deriveGrantId(network, tx.txidDisplayBytes, deriveAccountKey(script), instruction.assetId)
    : instruction.grantId ?? null;
  const recipients = (instruction.allocations ?? []).map(({ receiverOutputIndex, amount }) => ({
    ...output(receiverOutputIndex), amount: String(amount), tokens: formatTokens(amount),
  }));
  const total = recipients.reduce((n, r) => n + BigInt(r.amount), 0n);
  const eligible = authReason === 'VALID' && sameScript !== false &&
    (!agent || (agent.address && agent.address !== address)) &&
    (!agent || (instruction.cap > 0n && (!position.confirmed || instruction.expiry > position.height))) &&
    (operation === 'transfer' || !position.confirmed || position.height >= since) &&
    recipients.every(r => r.address && BigInt(r.amount) > 0n) && total <= MAX_U128;
  const chain = {
    txid: tx.txidDisplayBytes, ...position, operation, grantId,
    ...(agent ? { assetId: instruction.assetId, agent, cap: String(instruction.cap),
      capTokens: formatTokens(instruction.cap), expiry: instruction.expiry, expectedContext: instruction.expectedContext } : {}),
    ...(instruction.assetLocator ? { assetLocator: instruction.assetLocator } : {}),
    authorization: { inputIndex: authInputIndex, address, scriptType: script ? classifyScriptPubKey(script) : null,
      sighash: !input ? null : input.sighashType === 0 ? 'DEFAULT' : input.sighashType === 1 ? 'ALL' : 'UNSUPPORTED',
      eligible: authReason === 'VALID', reason: authReason, allInputsSameScript: sameScript },
    recipients, meetsStructuralChecks: !!eligible,
  };
  return { chain, indexed: { txid: chain.txid, txIndex: position.txIndex,
    inputCount: inputs.length, inputs, outputs: tx.outputs } };
}
