import {NetworkId, deriveAccountKey, deriveGrantId, encodeAgentKeyInstruction, decodeAgentKeyInstruction} from '@aibrc/protocol';

// Two separate alternatives. Each transaction would have just one marker.
const network = NetworkId.SIGNET;
const owner = deriveAccountKey('5120' + '11'.repeat(32));
const grantId = deriveGrantId(network, '33'.repeat(32), owner, 'ab'.repeat(32));
const alternatives = [{operation:'revoke', grantId}, {operation:'revoke_all'}];
console.log(JSON.stringify(alternatives.map(choice => {
  const bytes = encodeAgentKeyInstruction({...choice, network, authInputIndex:0});
  return {payloadHex:bytes.toString('hex'), instruction:decodeAgentKeyInstruction(bytes)};
}), null, 2));
