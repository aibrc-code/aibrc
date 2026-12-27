import { Buffer } from "buffer";
/** AIP-0009. Delivery outputs. */
import { sha256 } from "@noble/hashes/sha256";
import {
  HEADER_LENGTH, MAGIC, MAX_AIBRC_PAYLOAD_BYTES, MAX_U128, ProtocolError,
  classifyScriptPubKey, deriveAccountKey, validateAuthorization,
  type ApplyResult, type NetworkId, type ProtocolState, type ReasonCode, type TransactionContext,
} from "./index.js";

export const DELIVERY_VERSION = 3;
export const MAX_DELIVERY_INPUTS = 16;
export type DeliveryFailure = "BAD_LAYOUT" | "INVALID_AUTH" | "BAD_COUNT" | "MISSING_DELIVERY"
  | "WRONG_ASSET" | "MIXED_OWNERS" | "BAD_KIND" | "BAD_OUTPUT" | "DUPLICATE_OUTPUT";
export type DeliveryPoint = Readonly<{ txidDisplayBytes: string; vout: number }>;
export type Delivery = DeliveryPoint & Readonly<{ assetId: string; owner: string; amount: bigint }>;
export type DeliveryLeg = Readonly<{ kind: 0 | 1; vout: number; amount: bigint }>;
export type DeliveryInstruction =
  | Readonly<{ kind: "CREATE"; assetId: string; authVin: number; vout: number; amount: bigint }>
  | Readonly<{ kind: "MOVE"; assetId: string; count: number; legs: readonly DeliveryLeg[] }>;
export type DeliveryCredit = Readonly<{ assetId: string; owner: string; amount: bigint;
  reason: "ALLOCATION" | "SURPLUS" | "REFUND" }>;
export interface DeliveryEffect {
  readonly result: ApplyResult;
  readonly spent: readonly (Delivery | null)[];
  readonly created: readonly Delivery[];
  readonly credits: readonly DeliveryCredit[];
  readonly debit?: Readonly<{ assetId: string; owner: string; amount: bigint }>;
  readonly moveCount: number;
}

const id = /^[0-9a-f]{64}$/;
const u16 = (n: number) => Number.isInteger(n) && n >= 0 && n <= 65535;
function requireWire(ok: unknown, reason: ReasonCode): asserts ok {
  if (!ok) throw new ProtocolError(reason);
}
function requireState(ok: unknown): asserts ok {
  // Missing authoritative facts are not equivalent to a verified absent outpoint.
  if (!ok) throw new Error("DELIVERY_STATE_UNAVAILABLE");
}
export function deliveryActive(height: number, activation: number | null | undefined): boolean {
  if (activation == null) return false;
  requireState(Number.isSafeInteger(activation) && activation >= 0 && activation <= 0xffffffff);
  return height >= activation;
}

export function deliveryKey(point: DeliveryPoint): string {
  requireState(id.test(point.txidDisplayBytes) && Number.isInteger(point.vout) && point.vout >= 0 && point.vout <= 0xffffffff);
  return point.txidDisplayBytes + ":" + point.vout;
}
export function assertDeliveryRow(row: Delivery): void {
  requireState(id.test(row.assetId) && id.test(row.owner) && id.test(row.txidDisplayBytes)
    && u16(row.vout) && typeof row.amount === "bigint" && row.amount > 0n && row.amount <= MAX_U128);
}

function checkLegs(legs: readonly DeliveryLeg[], tx?: TransactionContext) {
  const seen = new Set<number>();
  let total = 0n;
  for (const leg of legs) {
    requireWire(leg.kind === 0 || leg.kind === 1, "BAD_KIND");
    requireWire(u16(leg.vout), "BAD_OUTPUT");
    if (tx) {
      const output = tx.outputs[leg.vout];
      requireWire(output && classifyScriptPubKey(output.scriptPubKeyHex) !== "UNSUPPORTED", "BAD_OUTPUT");
    }
    requireWire(!seen.has(leg.vout), "DUPLICATE_OUTPUT");
    seen.add(leg.vout);
    requireWire(leg.amount !== 0n, "ZERO_AMOUNT");
    requireWire(typeof leg.amount === "bigint" && leg.amount > 0n && (total += leg.amount) <= MAX_U128, "U128_OVERFLOW");
  }
}

export function encodeDelivery(network: NetworkId, op: DeliveryInstruction): Buffer {
  requireWire(Number.isInteger(network) && network >= 0 && network <= 3, "UNKNOWN_NETWORK");
  requireWire(id.test(op.assetId), "UNKNOWN_ASSET");
  const create = op.kind === "CREATE";
  requireWire(create || op.kind === "MOVE", "UNKNOWN_OPCODE");
  if (!create) requireWire(op.legs.length === 1 || op.legs.length === 2, "BAD_LAYOUT");
  const body = Buffer.alloc(create ? 52 : 33 + 19 * op.legs.length);
  if (create) {
    requireWire(u16(op.authVin), "INVALID_AUTH");
    checkLegs([{kind:1, vout:op.vout, amount:op.amount}]);
    body.writeUInt16BE(op.authVin, 0);
    body.write(op.assetId,2,"hex");
    body.writeUInt16BE(op.vout,34);
    body.write(op.amount.toString(16).padStart(32,"0"),36,"hex");
  } else {
    requireWire(u16(op.count) && op.count > 0 && op.count <= MAX_DELIVERY_INPUTS,"BAD_COUNT");
    checkLegs(op.legs);
    body.write(op.assetId,0,"hex");
    body[32] = op.count;
    op.legs.forEach(({kind,vout,amount},i)=>{
      const off = 33 + 19*i;
      body[off] = kind;
      body.writeUInt16BE(vout,off+1);
      body.write(amount.toString(16).padStart(32,"0"),off+3,"hex");
    });
  }
  return Buffer.concat([MAGIC,Buffer.from([DELIVERY_VERSION,network,create ? 7 : 8,0,body.length]),body]);
}

/** Structural decoding only. Height is selected by the caller before parsing a body. */
export function decodeDelivery(raw: Buffer, network: NetworkId): DeliveryInstruction {
  requireWire(raw.subarray(0,4).equals(MAGIC),"NOT_AIBRC");
  requireWire(raw.length >= HEADER_LENGTH,"TRUNCATED_PAYLOAD");
  requireWire(raw.length <= MAX_AIBRC_PAYLOAD_BYTES,"PAYLOAD_TOO_LARGE");
  requireWire(raw[5] === network && network <= 3,"UNKNOWN_NETWORK");
  requireWire(raw[4] === DELIVERY_VERSION,"UNKNOWN_VERSION");
  requireWire(raw[6] === 7 || raw[6] === 8,"UNKNOWN_OPCODE");
  const body = raw.subarray(HEADER_LENGTH);
  requireWire(body.length === raw.readUInt16BE(7),"LENGTH_MISMATCH");
  requireWire(body.length === 52 || (raw[6] === 8 && body.length === 71),"BAD_LAYOUT");
  const quantity = (off:number) => BigInt("0x"+body.toString("hex",off,off+16));
  if (raw[6] === 7) return {kind:"CREATE",authVin:body.readUInt16BE(),assetId:body.toString("hex",2,34),
    vout:body.readUInt16BE(34),amount:quantity(36)};
  const legs: DeliveryLeg[] = [];
  for (let off=33; off<body.length; off+=19) {
    legs.push({kind:body[off] as 0|1, vout:body.readUInt16BE(off+1),amount:quantity(off+3)});
  }
  return {kind:"MOVE",assetId:body.toString("hex",0,32),count:body[32]!,legs};
}

/** K9 order, shared by both block engines. A single canonical v3 marker
 * keeps CREATE and MOVE on the original pre-spend balances. In every other
 * transaction, credit each spent output to its owner before evaluating the
 * ordinary instruction. A rejected ordinary instruction keeps the credits.
 * The caller stages the whole block and rolls it back on upgrade or error.
 * A concrete result is only for an already classified no-op. */
export function settleDeliveries(
  state: ProtocolState, tx: TransactionContext, network: NetworkId,
  inputs: readonly (DeliveryPoint | null)[], lookup: (key: string) => Delivery | undefined,
  marker: Buffer | null, instruction: ApplyResult | (() => ApplyResult), activeLocks?: ReadonlyMap<string,bigint>,
): DeliveryEffect {
  requireState(id.test(tx.txid) && (typeof instruction==="function" || instruction.status!=="NEEDS_UPGRADE"));
  const evaluate=()=>{
    const result=typeof instruction==="function"?instruction():instruction;
    requireState(result.status!=="NEEDS_UPGRADE");
    return result;
  };
  const spent = inputs.map(point => {
    if (!point) return null; // verified coinbase
    const key = deliveryKey(point), row = lookup(key);
    if (!row) return null;
    assertDeliveryRow(row);
    requireState(deliveryKey(row) === key && state.assetsById.has(row.assetId));
    return row;
  });
  const hits = spent.filter((x): x is Delivery => x !== null);
  requireState(new Set(hits.map(deliveryKey)).size === hits.length);
  const created: Delivery[] = [], credits: DeliveryCredit[] = [];
  let result: ApplyResult | undefined, moveCount = 0, debit: DeliveryEffect["debit"];
  if (marker) {
    // Validate the actual classification before committing any v3 effects.
    evaluate();
    requireState(inputs.length === tx.inputs.length);
    try {
      const op = decodeDelivery(marker,network);
      const {assetId} = op;
      requireWire(state.assetsById.get(assetId)?.network === network,"UNKNOWN_ASSET");
      if (op.kind === "CREATE") {
        const input = tx.inputs[op.authVin];
        requireWire(input && inputs[op.authVin] && validateAuthorization(input) === "VALID","INVALID_AUTH");
        checkLegs([{kind:1,vout:op.vout,amount:op.amount}],tx);
        const owner = deriveAccountKey(input.prevoutScriptPubKeyHex);
        const key = assetId+":"+owner, balance = state.balances.get(key) ?? 0n;
        const locked = activeLocks?.get(key) ?? 0n;
        requireState(locked >= 0n && locked <= balance);
        requireWire(balance-locked >= op.amount,"INSUFFICIENT_BALANCE");
        debit = {assetId,owner,amount:op.amount};
        created.push({txidDisplayBytes:tx.txid,vout:op.vout,assetId,
          owner:deriveAccountKey(tx.outputs[op.vout]!.scriptPubKeyHex),amount:op.amount});
      } else {
        requireWire(op.count > 0 && op.count <= MAX_DELIVERY_INPUTS && op.count <= spent.length,"BAD_COUNT");
        const group = spent.slice(0,op.count).filter((x): x is Delivery => x !== null);
        requireWire(group.length,"MISSING_DELIVERY");
        requireWire(group.every(row => row.assetId === assetId),"WRONG_ASSET");
        const owner = group[0]!.owner;
        requireWire(group.every(row => row.owner === owner),"MIXED_OWNERS");
        checkLegs(op.legs,tx);
        moveCount = op.count;
        let remaining = group.reduce((sum,row)=>sum+row.amount,0n);
        requireState(remaining <= MAX_U128);
        for (const leg of op.legs) {
          if (!remaining) break;
          const amount = remaining < leg.amount ? remaining : leg.amount;
          const dest = deriveAccountKey(tx.outputs[leg.vout]!.scriptPubKeyHex);
          if (leg.kind) created.push({txidDisplayBytes:tx.txid,vout:leg.vout,assetId,owner:dest,amount});
          else credits.push({assetId,owner:dest,amount,reason:"ALLOCATION"});
          remaining -= amount;
        }
        if (remaining) credits.push({assetId,owner,amount:remaining,reason:"SURPLUS"});
      }
      result = {status:"APPLIED",reason:"VALID",assetId};
    } catch (error) {
      if (!(error instanceof ProtocolError)) throw error;
      result = {status:"NO_OP", reason:error.reason};
    }
  }
  for (const row of spent.slice(moveCount)) {
    if (row) credits.push({assetId:row.assetId,owner:row.owner,amount:row.amount,reason:"REFUND"});
  }
  const next = new Map<string,bigint>();
  function change(key: string, amount: bigint) {
    const value = (next.get(key) ?? state.balances.get(key) ?? 0n) + amount;
    requireState(value >= 0n && value <= MAX_U128);
    next.set(key,value);
  }
  for (const row of created) requireState(!lookup(deliveryKey(row)));
  if (debit) change(debit.assetId+":"+debit.owner,-debit.amount);
  for (const row of credits) change(row.assetId+":"+row.owner,row.amount);
  for (const [key,value] of next) {
    if (value) state.balances.set(key,value);
    else state.balances.delete(key);
  }
  return {result:result??evaluate(),spent,created,credits,moveCount,...(debit ? {debit} : {})};
}

/** Canonical append. Streaming a sorted D cursor avoids materializing all rows. */
export function* deliveryStateChunks(base: Buffer, ordered: Iterable<Delivery>): Generator<Buffer> {
  requireState(base.at(-1)===125);
  let prev: Delivery | undefined;
  for (const row of ordered) {
    assertDeliveryRow(row);
    if (prev) {
      requireState(row.txidDisplayBytes > prev.txidDisplayBytes ||
        (row.txidDisplayBytes === prev.txidDisplayBytes && row.vout > prev.vout));
      yield Buffer.from(",");
    } else {
      yield base.subarray(0,-1);
      yield Buffer.from(',"deliveries":[');
    }
    yield Buffer.from(JSON.stringify([row.txidDisplayBytes,row.vout,row.assetId,row.owner,row.amount.toString()]));
    prev = row;
  }
  yield prev ? Buffer.from("]}") : base;
}

export function deliveryStateHash(base: Buffer, ordered: Iterable<Delivery>): string {
  const hash = sha256.create();
  for (const chunk of deliveryStateChunks(base,ordered)) hash.update(chunk);
  return Buffer.from(hash.digest()).toString("hex");
}
