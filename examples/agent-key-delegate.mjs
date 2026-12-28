import {NetworkId, deriveAccountKey, deriveGrantContext, encodeAgentKeyInstruction, decodeAgentKeyInstruction} from '@aibrc/protocol';

// Synthetic first grant with no prior owner epoch, group revision or remaining units.
const network = NetworkId.SIGNET;
const assetId = 'ab'.repeat(32), zero = '00'.repeat(32);
const owner = deriveAccountKey('5120' + '11'.repeat(32));
const agent = deriveAccountKey('0014' + '22'.repeat(20));
const expectedContext = deriveGrantContext(network, owner, agent, assetId, zero, zero, 0n);
const bytes = encodeAgentKeyInstruction({operation:'delegate', network, assetId, expectedContext,
  authInputIndex:1, agentOutputIndex:1, cap:1_000_000_000n, expiry:850000});
const instruction = decodeAgentKeyInstruction(bytes);
console.log(JSON.stringify({payloadHex:bytes.toString('hex'), instruction},
  (_, v) => typeof v === 'bigint' ? String(v) : v, 2));
