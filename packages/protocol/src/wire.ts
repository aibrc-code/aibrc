import { Buffer } from "buffer";
import { sha256Bytes } from "./hash.js";

export const MAGIC = Buffer.from("41494252", "hex");
export const WIRE_VERSION = 1;
export const HEADER_LENGTH = 9;
export const MAX_AIBRC_PAYLOAD_BYTES = 480;
export const MAX_PROTOCOL_PAYLOAD_BYTES = MAX_AIBRC_PAYLOAD_BYTES;
export const COMPAT_PAYLOAD_BYTES = 80;
export const MAX_ALLOCATIONS = 25;
export const MAX_U128 = (1n << 128n) - 1n;

export enum NetworkId {
  MAINNET = 0,
  TESTNET = 1,
  SIGNET = 2,
  REGTEST = 3,
}

export type ReasonCode =
  | import('./delivery.js').DeliveryFailure
  | "VALID"
  | "NOT_AIBRC"
  | "NON_MINIMAL_PUSH"
  | "PUSH_LENGTH_MISMATCH"
  | "TRAILING_SCRIPT_OPERATION"
  | "TRUNCATED_PAYLOAD"
  | "PAYLOAD_TOO_LARGE"
  | "LENGTH_MISMATCH"
  | "UNKNOWN_NETWORK"
  | "UNKNOWN_VERSION"
  | "UNKNOWN_OPCODE"
  | "DUPLICATE_STATE_INSTRUCTION"
  | "NAME_POLICY_CONTEXT_REQUIRED"
  | "INVALID_NAME_POLICY"
  | "INVALID_NAME"
  | "DUPLICATE_NAME"
  | "ZERO_SUPPLY"
  | "INVALID_AUTH_INPUT"
  | "INVALID_OWNER_OUTPUT"
  | "INVALID_RECEIVER_OUTPUT"
  | "RECEIVER_OUTPUT_INDEX_OUT_OF_RANGE"
  | "UNSUPPORTED_SCRIPT"
  | "UNSUPPORTED_SIGHASH"
  | "UNKNOWN_ASSET"
  | "ZERO_AMOUNT"
  | "EMPTY_ALLOCATIONS"
  | "TOO_MANY_ALLOCATIONS"
  | "NON_CANONICAL_INTEGER"
  | "U128_OVERFLOW"
  | "INSUFFICIENT_BALANCE";

export class ProtocolError extends Error {
  constructor(public readonly reason: ReasonCode) {
    super(reason);
    this.name = "ProtocolError";
  }
}

export function assertUInt(value: number, max: number, reason: ReasonCode): void {
  if (!Number.isInteger(value) || value < 0 || value > max) throw new ProtocolError(reason);
}

export function encodeU128(value: bigint): Buffer {
  if (value < 0n || value > MAX_U128) throw new ProtocolError("U128_OVERFLOW");
  return Buffer.from(value.toString(16).padStart(32, "0"), "hex");
}

export function encodeVarUint(value: bigint, max: bigint, overflowReason: ReasonCode = "U128_OVERFLOW"): Buffer {
  if (value < 0n || value > max) throw new ProtocolError(overflowReason);
  const bytes: number[] = [];
  let remaining = value;
  do {
    let byte = Number(remaining & 0x7fn);
    remaining >>= 7n;
    if (remaining !== 0n) byte |= 0x80;
    bytes.push(byte);
  } while (remaining !== 0n);
  return Buffer.from(bytes);
}

export function decodeVarUint(
  buffer: Buffer,
  offset: number,
  max: bigint,
  overflowReason: ReasonCode = "U128_OVERFLOW",
): { value: bigint; nextOffset: number } {
  let value = 0n;
  let shift = 0n;
  let cursor = offset;
  for (;;) {
    if (cursor >= buffer.length) throw new ProtocolError("TRUNCATED_PAYLOAD");
    const byte = buffer[cursor]!;
    const low = BigInt(byte & 0x7f);
    if (shift >= 128n && low !== 0n) throw new ProtocolError(overflowReason);
    value |= low << shift;
    cursor += 1;
    if ((byte & 0x80) === 0) {
      if (cursor - offset > 1 && low === 0n) throw new ProtocolError("NON_CANONICAL_INTEGER");
      if (value > max) throw new ProtocolError(overflowReason);
      return { value, nextOffset: cursor };
    }
    shift += 7n;
    if (shift > 133n) throw new ProtocolError(overflowReason);
  }
}

export function envelope(network: NetworkId, opcode: number, body: Buffer, version = WIRE_VERSION): Buffer {
  if (!Object.values(NetworkId).includes(network)) throw new ProtocolError("UNKNOWN_NETWORK");
  const totalLength = HEADER_LENGTH + body.length;
  if (totalLength > MAX_PROTOCOL_PAYLOAD_BYTES) throw new ProtocolError("PAYLOAD_TOO_LARGE");
  const header = Buffer.alloc(HEADER_LENGTH);
  MAGIC.copy(header, 0);
  header.writeUInt8(version, 4);
  header.writeUInt8(network, 5);
  header.writeUInt8(opcode, 6);
  header.writeUInt16BE(body.length, 7);
  return Buffer.concat([header, body]);
}

interface ParsedEnvelope {
  version: number;
  network: NetworkId;
  opcode: number;
  declaredBodyLength: number;
  body: Buffer;
}

export function parseEnvelopeHeader(payload: Buffer): ParsedEnvelope {
  if (payload.length < 4 || !payload.subarray(0, 4).equals(MAGIC)) throw new ProtocolError("NOT_AIBRC");
  if (payload.length < HEADER_LENGTH) throw new ProtocolError("TRUNCATED_PAYLOAD");
  if (payload.length > MAX_PROTOCOL_PAYLOAD_BYTES) throw new ProtocolError("PAYLOAD_TOO_LARGE");
  const version = payload.readUInt8(4);
  const network = payload.readUInt8(5);
  const opcode = payload.readUInt8(6);
  if (network > NetworkId.REGTEST) throw new ProtocolError("UNKNOWN_NETWORK");
  return {
    version,
    network,
    opcode,
    declaredBodyLength: payload.readUInt16BE(7),
    body: payload.subarray(HEADER_LENGTH),
  };
}

export function assertBodyLength(parsed: ParsedEnvelope): void {
  if (parsed.declaredBodyLength !== parsed.body.length) throw new ProtocolError("LENGTH_MISMATCH");
}

export function taggedHash(tag: string, message: Buffer): string {
  const tagHash = sha256Bytes(Buffer.from(tag, "utf8"));
  return sha256Bytes(tagHash, tagHash, message).toString("hex");
}

export function normalizedHex(hex: string, bytes?: number): Buffer {
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0 || (bytes !== undefined && hex.length !== bytes * 2)) {
    throw new ProtocolError("TRUNCATED_PAYLOAD");
  }
  return Buffer.from(hex, "hex");
}

export function isCanonicalHex(hex: string): boolean {
  return /^[0-9a-fA-F]+$/.test(hex) && hex.length % 2 === 0;
}

export function isOpReturnScript(scriptPubKeyHex: string): boolean {
  return isCanonicalHex(scriptPubKeyHex) && Buffer.from(scriptPubKeyHex, "hex")[0] === 0x6a;
}
