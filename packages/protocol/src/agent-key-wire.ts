import { Buffer } from "buffer";
import {
  MAX_ALLOCATIONS, MAX_U128, NetworkId, ProtocolError, assertBodyLength, assertUInt,
  decodeVarUint, encodeU128, encodeVarUint, envelope, normalizedHex, parseEnvelopeHeader, taggedHash,
} from "./wire.js";
import type { Allocation } from "./index.js";

export const AGENT_KEY_WIRE_VERSION = 2;
const opcodes = { delegate: 3, revoke: 4, transfer_for: 5, revoke_all: 6 } as const;
export type AgentKeyOperation = keyof typeof opcodes;

interface Input {
  network: NetworkId;
  authInputIndex: number;
}

export type AgentKeyInstruction = Input & (
  | { operation: "delegate"; assetId: string; agentOutputIndex: number; cap: bigint; expiry: number; expectedContext: string }
  | { operation: "revoke"; grantId: string }
  | { operation: "transfer_for"; grantId: string; allocations: readonly Allocation[] }
  | { operation: "revoke_all" }
);

function networkByte(network: NetworkId): Buffer {
  assertUInt(network, NetworkId.REGTEST, "UNKNOWN_NETWORK");
  return Buffer.from([network]);
}

function id(value: string): Buffer {
  return normalizedHex(value, 32);
}

export function deriveGrantId(network: NetworkId, confirmedTxid: string, owner: string, assetId: string): string {
  return taggedHash("AIBRC/grant/v1", Buffer.concat([networkByte(network), id(confirmedTxid), Buffer.from([0]), id(owner), id(assetId)]));
}

export function deriveOwnerEpoch(network: NetworkId, owner: string, blockHash: string, confirmedTxid: string): string {
  return taggedHash("AIBRC/owner-epoch/v1", Buffer.concat([networkByte(network), id(owner), id(blockHash), id(confirmedTxid)]));
}

export function deriveGroupRevision(network: NetworkId, owner: string, agent: string, assetId: string, blockHash: string, confirmedTxid: string): string {
  return taggedHash("AIBRC/group-revision/v1", Buffer.concat([
    networkByte(network), id(owner), id(agent), id(assetId), id(blockHash), id(confirmedTxid),
  ]));
}

export function grantContextDigest(network: NetworkId, owner: string, agent: string, assetId: string, epoch: string, revision: string, remaining: bigint): string {
  if (typeof remaining !== "bigint") throw new TypeError("remaining must be a bigint");
  return taggedHash("AIBRC/expected-context/v1", Buffer.concat([
    networkByte(network), id(owner), id(agent), id(assetId), id(epoch), id(revision), encodeU128(remaining),
  ]));
}

export function deriveGrantContext(network: NetworkId, owner: string, agent: string, assetId: string, epoch: string, revision: string, remaining: bigint): string {
  return grantContextDigest(network, owner, agent, assetId, epoch, revision, remaining).slice(0, 22);
}

function receiverIndex(index: number): Buffer {
  assertUInt(index, 0xffff, "RECEIVER_OUTPUT_INDEX_OUT_OF_RANGE");
  return encodeVarUint(BigInt(index), 0xffffn, "RECEIVER_OUTPUT_INDEX_OUT_OF_RANGE");
}

export function encodeAgentKeyInstruction(input: AgentKeyInstruction): Buffer {
  assertUInt(input.network, NetworkId.REGTEST, "UNKNOWN_NETWORK");
  assertUInt(input.authInputIndex, 0xffff, "INVALID_AUTH_INPUT");
  const auth = Buffer.alloc(2);
  auth.writeUInt16BE(input.authInputIndex);
  const fields: Buffer[] = [auth];
  switch (input.operation) {
    case "delegate": {
      if (!Number.isInteger(input.expiry) || input.expiry < 0 || input.expiry > 0xffffffff) throw new RangeError("expiry must be uint32");
      const expiry = Buffer.alloc(4);
      expiry.writeUInt32BE(input.expiry);
      fields.push(id(input.assetId), receiverIndex(input.agentOutputIndex), encodeVarUint(input.cap, MAX_U128), expiry, normalizedHex(input.expectedContext, 11));
      break;
    }
    case "revoke":
      fields.push(id(input.grantId));
      break;
    case "revoke_all":
      break;
    case "transfer_for":
      if (input.allocations.length === 0) throw new ProtocolError("EMPTY_ALLOCATIONS");
      if (input.allocations.length > MAX_ALLOCATIONS) throw new ProtocolError("TOO_MANY_ALLOCATIONS");
      fields.push(Buffer.from([input.allocations.length]), id(input.grantId));
      for (const item of input.allocations) fields.push(receiverIndex(item.receiverOutputIndex), encodeVarUint(item.amount, MAX_U128));
      break;
    default:
      throw new ProtocolError("UNKNOWN_OPCODE");
  }
  return envelope(input.network, opcodes[input.operation], Buffer.concat(fields), AGENT_KEY_WIRE_VERSION);
}

type Header = ReturnType<typeof parseEnvelopeHeader>;

function operationFor(opcode: number): AgentKeyOperation | null {
  switch (opcode) {
    case opcodes.delegate: return "delegate";
    case opcodes.revoke: return "revoke";
    case opcodes.transfer_for: return "transfer_for";
    case opcodes.revoke_all: return "revoke_all";
    default: return null;
  }
}

/** Rule 33 projects only a complete actual fixed prefix, even on a declared-length error. */
export function agentKeyPrefix({ opcode, body }: Header) {
  const operation = operationFor(opcode);
  const grantOffset = operation === "transfer_for" ? 3 : 2;
  const hasGrant = (operation === "revoke" || operation === "transfer_for") && body.length >= grantOffset + 32;
  return {
    grantId: hasGrant ? body.toString("hex", grantOffset, grantOffset + 32) : null,
    assetId: operation === "delegate" && body.length >= 34 ? body.toString("hex", 2, 34) : null,
    operation,
  };
}

function ensureBytes(body: Buffer, end: number): void {
  if (body.length < end) throw new ProtocolError("TRUNCATED_PAYLOAD");
}

function ensureEnd(body: Buffer, end: number): void {
  if (end !== body.length) throw new ProtocolError("LENGTH_MISMATCH");
}

export function decodeAgentKeyBody(parsed: Header): AgentKeyInstruction {
  const { body, network, opcode } = parsed;
  const operation = operationFor(opcode);
  if (!operation) throw new ProtocolError("UNKNOWN_OPCODE");
  assertBodyLength(parsed);
  const prefixLength = operation === "revoke_all" ? 2 : operation === "transfer_for" ? 35 : 34;
  ensureBytes(body, prefixLength);
  const authInputIndex = body.readUInt16BE(0);
  switch (operation) {
    case "revoke_all":
      ensureEnd(body, 2);
      return { operation, network, authInputIndex };
    case "revoke":
      ensureEnd(body, 34);
      return { operation, network, authInputIndex, grantId: body.toString("hex", 2, 34) };
    case "delegate": {
      const agent = decodeVarUint(body, 34, 0xffffn, "RECEIVER_OUTPUT_INDEX_OUT_OF_RANGE");
      const cap = decodeVarUint(body, agent.nextOffset, MAX_U128);
      const end = cap.nextOffset + 4 + 11;
      ensureBytes(body, end);
      ensureEnd(body, end);
      return {
        operation, network, authInputIndex, assetId: body.toString("hex", 2, 34),
        agentOutputIndex: Number(agent.value), cap: cap.value, expiry: body.readUInt32BE(cap.nextOffset),
        expectedContext: body.toString("hex", cap.nextOffset + 4, end)
      };
    }
    case "transfer_for": {
      const count = body.readUInt8(2);
      if (count === 0) throw new ProtocolError("EMPTY_ALLOCATIONS");
      if (count > MAX_ALLOCATIONS) throw new ProtocolError("TOO_MANY_ALLOCATIONS");
      let offset = 35;
      const allocations: Allocation[] = [];
      for (let i = 0; i < count; i++) {
        const receiver = decodeVarUint(body, offset, 0xffffn, "RECEIVER_OUTPUT_INDEX_OUT_OF_RANGE");
        const amount = decodeVarUint(body, receiver.nextOffset, MAX_U128);
        allocations.push({ receiverOutputIndex: Number(receiver.value), amount: amount.value });
        offset = amount.nextOffset;
      }
      ensureEnd(body, offset);
      return { operation, network, authInputIndex, grantId: body.toString("hex", 3, 35), allocations };
    }
  }
}

export function decodeAgentKeyInstruction(payload: Buffer): AgentKeyInstruction {
  const parsed = parseEnvelopeHeader(payload);
  if (parsed.version !== AGENT_KEY_WIRE_VERSION) throw new ProtocolError("UNKNOWN_VERSION");
  return decodeAgentKeyBody(parsed);
}
