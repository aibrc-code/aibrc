import {NetworkId, deriveAccountKey, deriveGrantId, encodeAgentKeyInstruction, decodeAgentKeyInstruction} from '@aibrc/protocol';

// A grant ID is derived after confirmation. This transaction ID is synthetic.
const network = NetworkId.SIGNET;
const owner = deriveAccountKey('5120' + '11'.repeat(32));
const grantId = deriveGrantId(network, '33'.repeat(32), owner, 'ab'.repeat(32));
const bytes = encodeAgentKeyInstruction({operation:'transfer_for', network, grantId, authInputIndex:1,
  allocations:[{receiverOutputIndex:2, amount:100_000_000n}, {receiverOutputIndex:3, amount:50_000_000n}]});
const instruction = decodeAgentKeyInstruction(bytes);
console.log(JSON.stringify({payloadHex:bytes.toString('hex'), instruction},
  (_, v) => typeof v === 'bigint' ? String(v) : v, 2));
