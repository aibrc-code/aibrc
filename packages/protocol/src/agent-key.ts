import { Buffer } from "buffer";
import {
  applyDeploy, applyTransfer, classifyScriptPubKey, deriveAccountKey, NAME_POLICY_V1_SCHEDULE,
  namePolicyContextForBlock, type ApplyResult, type NamePolicyContext, type NamePolicySchedule,
  type ProtocolClassificationContext, type ProtocolState, type TransactionContext, type TxInputContext, type TxOutputContext,
} from "./index.js";
import { extractAibrcPayloadFromScript, classifyExtractedAibrcTransaction, extractAibrcPayloadsFromOutputs } from "./op-return.js";
import { MAX_U128, NetworkId, parseEnvelopeHeader, ProtocolError, isOpReturnScript, type ReasonCode } from "./wire.js";
import {
  AGENT_KEY_WIRE_VERSION, agentKeyPrefix, decodeAgentKeyBody, deriveGrantId, deriveGroupRevision, deriveOwnerEpoch,
  type AgentKeyInstruction, type AgentKeyOperation,
} from "./agent-key-wire.js";
import { settleDeliveries, DELIVERY_VERSION, type DeliveryPoint, type Delivery, type DeliveryEffect } from "./delivery.js";
import { GrantState, type Grant, type AgentKeyPreState } from "./agent-key-state.js";
import { applyAllocationBalances, validateAuthorization } from "./transfer-state.js";

export {
  AGENT_KEY_WIRE_VERSION, decodeAgentKeyInstruction, encodeAgentKeyInstruction,
  deriveGrantId, deriveOwnerEpoch, deriveGroupRevision, deriveGrantContext,
  type AgentKeyInstruction, type AgentKeyOperation,
} from "./agent-key-wire.js";
export { serializeAgentKeyState, type Grant, type GrantGroupRevision, type AgentKeyPreState } from "./agent-key-state.js";

/** Optional consumer guard. Independent of the activation schedule and never used by consensus. */
export function assertNoAgentKeyOutputs(outputs:readonly {script:Uint8Array}[]):void {
  for(const {script} of outputs){
    const parsed=extractAibrcPayloadFromScript(Buffer.from(script).toString("hex"));
    if(parsed.status==="VALID_AIBRC_PAYLOAD" && parsed.payload[4]===AGENT_KEY_WIRE_VERSION)
      throw new Error("AIBRC_AGENT_KEY_OUTPUT_NOT_ALLOWED");
  }
}

export type AgentKeyReason = ReasonCode | "MANAGEMENT_INPUT_SCRIPT_MISMATCH" | "INVALID_AGENT_OUTPUT"
  | "SELF_GRANT" | "ZERO_OWNER_BALANCE" | "GRANT_EXPIRY_TOO_EARLY" | "GRANT_CONTEXT_MISMATCH"
  | "UNKNOWN_GRANT" | "NOT_GRANT_OWNER" | "NOT_GRANT_AGENT" | "GRANT_EPOCH_MISMATCH"
  | "GRANT_NOT_ACTIVE" | "GRANT_EXPIRED" | "ALLOWANCE_EXCEEDED";

interface ResultFields {
  grantId: string | null;
  debitedAccount: string | null;
  signingAccount: string | null;
  assetId: string | null;
  operation: AgentKeyOperation | null;
  cleanup: boolean;
}

export interface AgentKeyResult extends ResultFields {
  status: "APPLIED" | "NO_OP";
  reason: AgentKeyReason;
}

export interface AgentKeyRules {
  expectedNetwork: NetworkId;
  activationHeight?: number | null;
  namePolicy?: NamePolicySchedule;
  /** Activation heights from the verified schedule for versions later than wire 2. */
  futureActivationHeights?: ReadonlyMap<number, number>;
}

export interface AgentKeyBlockTransaction {
  /** Bitcoin-verified stripped txid, in RPC display byte order. */
  readonly txid: string;
  readonly txIndex: number;
  /** Actual Bitcoin input count, independent of how many prevouts have arrived. */
  readonly inputCount: number;
  /** Prevout scripts and sighash types derived from the original Bitcoin-validated inputs. */
  readonly inputs?: readonly (TxInputContext | null | undefined)[];
  readonly outputs: readonly TxOutputContext[];
}

/** A block-local overlay, owned by the indexer. Only input points and
 * effects cross this boundary. The mutable ordinary ledger stays private. */
export interface IndexedDelivery {
  points(txIndex:number):readonly (DeliveryPoint|null)[]|undefined;
  get(key:string):Delivery|undefined;
  record(txid:string,txIndex:number,effect:DeliveryEffect,raw:Buffer|null,grantActive?:boolean):void;
}

export interface AgentKeyBlock {
  readonly height: number;
  /** Verified hash of this block in display byte order. Chain selection belongs to the caller. */
  readonly hash: string;
  readonly transactions: readonly AgentKeyBlockTransaction[];
}

/** Query facts from the same transaction position. Never part of the six consensus result fields. */
export interface AgentKeyEffect {
  readonly agent: string | null;
  readonly replacedGrantId: string | null;
  readonly replacedRemaining: string | null;
  readonly grantState: "IMMATURE" | "ACTIVE" | "EXPIRED" | "OLD_EPOCH" | "EXHAUSTED" | "REVOKED" | "CLEANED" | null;
  readonly beforeRemaining: string | null;
  readonly remaining: string | null;
  readonly spent: string;
  readonly disposition: "CREATED" | "REPLACED" | "REVOKED" | "CLEANED" | "INVALIDATED_ALL" | "SPENT" | "EXHAUSTED" | "NO_OP";
}
interface Observation { prior?: Grant; agent?: string; replaced?: string }

/** Index history only. A spent or subsequently revoked grant cannot be inferred from head state. */
export interface PaymentTerms {
  readonly height: number;
  readonly expiry: number;
  readonly grantE: string;
  readonly locatorHeight: number;
  readonly locatorIndex: number;
}
export interface AgentKeyTransactionOutcome {
  readonly paymentTerms?: PaymentTerms;
  readonly txid: string;
  readonly txIndex: number;
  readonly result: ApplyResult | AgentKeyResult;
  readonly agentKeyEffect?: AgentKeyEffect;
}

export type AgentKeyBlockResult =
  | { status: "APPLIED"; transactions: AgentKeyTransactionOutcome[]; rollback(): void }
  | { status: "NEEDS_UPGRADE"; reason: "UNKNOWN_VERSION"; txIndex: number };

/** Missing verified data is a block-processing failure, never a transaction result. */
export class AgentKeyEvidenceError extends Error {
  constructor(message: string, readonly txIndex?: number, readonly inputIndex?: number,
    readonly reason: "MISSING_PREVOUT" | "MISSING_BLOCK_OR_RULE_DATA" = "MISSING_BLOCK_OR_RULE_DATA") { super(message); }
}
class UpgradeRequired extends Error {
  constructor(readonly txIndex: number) { super("UNKNOWN_VERSION"); }
}

function hash32(value: string): string {
  if (typeof value !== "string" || !/^[a-fA-F0-9]{64}$/.test(value)) throw new AgentKeyEvidenceError("32-byte identity required");
  return value.toLowerCase();
}

function scriptBytesKnown(value: unknown): value is string {
  return typeof value === "string" && /^(?:[a-fA-F0-9]{2})*$/.test(value);
}

function resolvedInputs(transaction: AgentKeyBlockTransaction): TxInputContext[] {
  const { inputs, inputCount } = transaction;
  if (!Number.isSafeInteger(inputCount) || inputCount < 0 || inputs?.length !== inputCount) {
    throw new AgentKeyEvidenceError("Complete prevouts required", transaction.txIndex, undefined, "MISSING_PREVOUT");
  }
  const result: TxInputContext[] = [];
  for (const [index, input] of inputs.entries()) {
    if (!input || !scriptBytesKnown(input.prevoutScriptPubKeyHex)) {
      throw new AgentKeyEvidenceError("Missing input prevout", transaction.txIndex, index, "MISSING_PREVOUT");
    }
    result.push(input);
  }
  return result;
}

function settled(fields: ResultFields, reason: AgentKeyReason): AgentKeyResult {
  return { status: reason === "VALID" ? "APPLIED" : "NO_OP", reason, ...fields };
}

function applyGrant(
  state: GrantState, instruction: Extract<AgentKeyInstruction, { operation: "delegate" }>,
  tx: TransactionContext, blockHash: string, owner: string, fields: ResultFields, observation?: Observation,
): AgentKeyResult {
  const { assetId, agentOutputIndex, cap, expiry, expectedContext, network } = instruction;
  if (state.protocol.assetsById.get(assetId)?.network !== network) return settled(fields, "UNKNOWN_ASSET");
  const output = tx.outputs[agentOutputIndex];
  if (!output || isOpReturnScript(output.scriptPubKeyHex)) return settled(fields, "INVALID_AGENT_OUTPUT");
  if (classifyScriptPubKey(output.scriptPubKeyHex) === "UNSUPPORTED") return settled(fields, "UNSUPPORTED_SCRIPT");
  const agent = deriveAccountKey(output.scriptPubKeyHex);
  if (owner === agent) return settled(fields, "SELF_GRANT");
  if (cap === 0n) return settled(fields, "ZERO_AMOUNT");
  if (state.balance(assetId, owner) === 0n) return settled(fields, "ZERO_OWNER_BALANCE");
  if (expiry < tx.blockHeight + 1) return settled(fields, "GRANT_EXPIRY_TOO_EARLY");
  if (expectedContext !== state.context(owner, agent, assetId)) return settled(fields, "GRANT_CONTEXT_MISMATCH");
  if (observation) {
    observation.agent = agent;
    const priorId = state.group(owner, agent, assetId)?.grantId;
    if (priorId) {
      observation.replaced = priorId;
      observation.prior = state.grants.get(priorId);
    }
  }
  const id = deriveGrantId(network, tx.txid, owner, assetId);
  state.replace({ id, owner, agent, asset: assetId, cap, remaining: cap, height: tx.blockHeight, expiry, grantE: state.epoch(owner) },
    deriveGroupRevision(network, owner, agent, assetId, blockHash, tx.txid));
  return settled({ ...fields, grantId: id }, "VALID");
}

function applyGrantPayment(
  state: GrantState, grant: Grant, instruction: Extract<AgentKeyInstruction, { operation: "transfer_for" }>,
  tx: TransactionContext, fields: ResultFields,
): AgentKeyResult {
  if (grant.grantE !== state.epoch(grant.owner)) return settled(fields, "GRANT_EPOCH_MISMATCH");
  if (tx.blockHeight < grant.height + 1) return settled(fields, "GRANT_NOT_ACTIVE");
  if (tx.blockHeight > grant.expiry) return settled(fields, "GRANT_EXPIRED");
  let total = 0n;
  for (const item of instruction.allocations) {
    if (item.amount === 0n) return settled(fields, "ZERO_AMOUNT");
    const output = tx.outputs[item.receiverOutputIndex];
    if (!output || isOpReturnScript(output.scriptPubKeyHex)) return settled(fields, "INVALID_RECEIVER_OUTPUT");
    if (classifyScriptPubKey(output.scriptPubKeyHex) === "UNSUPPORTED") return settled(fields, "UNSUPPORTED_SCRIPT");
    total += item.amount;
    if (total > MAX_U128) return settled(fields, "U128_OVERFLOW");
  }
  if (grant.remaining < total) return settled(fields, "ALLOWANCE_EXCEEDED");
  if (state.balance(grant.asset, grant.owner) < total) return settled(fields, "INSUFFICIENT_BALANCE");
  applyAllocationBalances(state.protocol, grant.asset, grant.owner, instruction.allocations, tx.outputs);
  if (grant.remaining === total) state.remove(grant);
  else state.grants.set(grant.id, { ...grant, remaining: grant.remaining - total });
  return settled(fields, "VALID");
}

function executeAgentKey(state: GrantState, parsed: ReturnType<typeof parseEnvelopeHeader>, tx: TransactionContext, blockHash: string, observation?: Observation): AgentKeyResult {
  const fields: ResultFields = { ...agentKeyPrefix(parsed), debitedAccount: null, signingAccount: null, cleanup: false };
  let instruction: AgentKeyInstruction;
  try {
    instruction = decodeAgentKeyBody(parsed);
  } catch (err) {
    if (!(err instanceof ProtocolError)) throw err;
    return settled(fields, err.reason);
  }
  const selected = tx.inputs[instruction.authInputIndex];
  if (selected && !Number.isInteger(selected.sighashType)) throw new AgentKeyEvidenceError("Missing verified input authorization");
  const auth = validateAuthorization(selected);
  if (auth !== "VALID") return settled(fields, auth);
  const script = selected!.prevoutScriptPubKeyHex.toLowerCase();
  const signer = deriveAccountKey(script);
  fields.signingAccount = signer;
  if (instruction.operation === "delegate" || instruction.operation === "revoke_all") fields.debitedAccount = signer;
  if (instruction.operation !== "transfer_for" && tx.inputs.some(input => input.prevoutScriptPubKeyHex.toLowerCase() !== script)) {
    return settled(fields, "MANAGEMENT_INPUT_SCRIPT_MISMATCH");
  }
  if (instruction.operation === "delegate") return applyGrant(state, instruction, tx, blockHash, signer, fields, observation);
  if (instruction.operation === "revoke_all") {
    state.epochs.set(signer, deriveOwnerEpoch(instruction.network, signer, blockHash, tx.txid));
    return settled(fields, "VALID");
  }
  const grant = state.grants.get(instruction.grantId);
  if (!grant) return settled(fields, "UNKNOWN_GRANT");
  if (instruction.operation === "revoke" && signer !== grant.owner) return settled(fields, "NOT_GRANT_OWNER");
  if (instruction.operation === "transfer_for" && signer !== grant.agent) return settled(fields, "NOT_GRANT_AGENT");
  if (observation) { observation.prior = grant; observation.agent = grant.agent; }
  fields.debitedAccount = grant.owner;
  fields.assetId = grant.asset;
  if (instruction.operation === "transfer_for") return applyGrantPayment(state, grant, instruction, tx, fields);
  fields.cleanup = state.epoch(grant.owner) !== grant.grantE;
  state.remove(grant, fields.cleanup ? undefined : deriveGroupRevision(instruction.network, grant.owner, grant.agent, grant.asset, blockHash, tx.txid));
  return settled(fields, "VALID");
}

/** Pure in-memory consumer of Bitcoin-verified block coordinates and script/witness facts. */
function indexedEffect(state: GrantState, height: number, result: AgentKeyResult, observation: Observation): AgentKeyEffect {
  const { prior, replaced } = observation;
  const applied = result.status === "APPLIED";
  // A parsed prefix alone does not prove that this signer may read the referenced grant's owner or balance.
  const current = result.grantId && (prior || applied) ? state.grants.get(result.grantId) : undefined;
  let disposition: AgentKeyEffect["disposition"] = "NO_OP";
  if (applied) {
    switch (result.operation) {
      case "delegate": disposition = replaced ? "REPLACED" : "CREATED"; break;
      case "revoke": disposition = result.cleanup ? "CLEANED" : "REVOKED"; break;
      case "revoke_all": disposition = "INVALIDATED_ALL"; break;
      case "transfer_for": disposition = current ? "SPENT" : "EXHAUSTED"; break;
    }
  }
  let grantState: AgentKeyEffect["grantState"] = null;
  if (current) {
    if (current.grantE !== state.epoch(current.owner)) grantState = "OLD_EPOCH";
    else if (height <= current.height) grantState = "IMMATURE";
    else grantState = height > current.expiry ? "EXPIRED" : "ACTIVE";
  } else if (disposition === "EXHAUSTED" || disposition === "REVOKED" || disposition === "CLEANED") {
    grantState = disposition;
  }
  const remaining = current?.remaining ?? (disposition === "EXHAUSTED" ? 0n : null);
  const deducted = (disposition === "SPENT" || disposition === "EXHAUSTED") ? prior!.remaining - remaining! : 0n;
  return {
    agent: observation.agent ?? null, replacedGrantId: replaced ?? null,
    replacedRemaining: replaced ? prior!.remaining.toString() : null,
    beforeRemaining: prior?.id === result.grantId ? prior.remaining.toString() : null,
    remaining: remaining?.toString() ?? null, grantState, spent: deducted.toString(), disposition,
  };
}

export class AgentKeyProtocol {
  readonly #state: GrantState;
  readonly #activation: number | null;
  readonly #future: ReadonlyMap<number, number>;
  readonly #names: NamePolicySchedule;

  constructor(rules: AgentKeyRules, verifiedPreState?: ProtocolState | AgentKeyPreState) {
    if (!rules || !Number.isInteger(rules.expectedNetwork) || rules.expectedNetwork < 0 || rules.expectedNetwork > NetworkId.REGTEST) {
      throw new AgentKeyEvidenceError("EXPECTED_NETWORK_REQUIRED");
    }
    this.#activation = rules.activationHeight ?? null;
    if (this.#activation !== null && (!Number.isSafeInteger(this.#activation) || this.#activation < 0)) {
      throw new AgentKeyEvidenceError("Invalid activation height");
    }
    const future = new Map(rules.futureActivationHeights);
    for (const [v, h] of future) {
      if (!Number.isInteger(v) || v <= AGENT_KEY_WIRE_VERSION || v > 255 || !Number.isSafeInteger(h) || h < 0) {
        throw new AgentKeyEvidenceError("Invalid future version schedule");
      }
    }
    this.#future = future;
    this.#names = { ...(rules.namePolicy ?? NAME_POLICY_V1_SCHEDULE) };
    if (verifiedPreState && "protocol" in verifiedPreState) {
      const { grants, grantGroups, ownerEpochs } = verifiedPreState;
      const k = this.#activation;
      if (k === null && (grants.length || grantGroups.length || ownerEpochs.length)) {
        throw new AgentKeyEvidenceError("Cold schedule cannot resume an activated pre-state");
      }
      if (k !== null && grants.some(grant => grant.height < k)) {
        throw new AgentKeyEvidenceError("Grant predates this schedule");
      }
    }
    this.#state = new GrantState(rules.expectedNetwork, verifiedPreState);
  }

  canonicalBytes(): Buffer { return this.#state.bytes(); }
  stateHash(): string { return this.#state.hash(); }
  balanceOf(asset: string, account: string): bigint { return this.#state.balance(hash32(asset), hash32(account)); }
  grant(id: string): Readonly<Grant> | undefined {
    const grant = this.#state.grants.get(hash32(id));
    return grant && { ...grant };
  }
  ownerEpoch(owner: string): string { return this.#state.epoch(hash32(owner)); }
  grantContext(owner: string, agent: string, asset: string): string {
    return this.#state.context(hash32(owner), hash32(agent), hash32(asset));
  }

  applyBlock(block: AgentKeyBlock): AgentKeyBlockResult { return this.runBlock(block, false); }

  applyIndexedBlock(block: AgentKeyBlock, delivery?:IndexedDelivery): AgentKeyBlockResult { return this.runBlock(block, true, delivery); }

  private runBlock(block: AgentKeyBlock, indexed: boolean, delivery?:IndexedDelivery): AgentKeyBlockResult {
    if (!block || !Number.isSafeInteger(block.height) || block.height < 0 || !Array.isArray(block.transactions)) {
      throw new AgentKeyEvidenceError("Missing verified block");
    }
    const blockHash = hash32(block.hash);
    const names = namePolicyContextForBlock(this.#names, block.height);
    const activatedVersions = new Set<number>();
    for (const [version, height] of this.#future) if (block.height >= height) activatedVersions.add(version);
    const context = { expectedNetwork: this.#state.network, activatedVersions, namePolicy: names };
    const transactions: AgentKeyBlockTransaction[] = [...block.transactions];
    if (transactions.some(tx => !tx || !Number.isSafeInteger(tx.txIndex) || tx.txIndex < 0)) {
      throw new AgentKeyEvidenceError("Missing verified transaction position");
    }
    transactions.sort((a, b) => a.txIndex - b.txIndex);
    try {
      const committed = this.#state.applyBlock(() => transactions.map((transaction, position) => {
        const { txIndex } = transaction;
        if (transactions[position - 1]?.txIndex === txIndex) {
          throw new AgentKeyEvidenceError("Invalid transaction position");
        }
        const txid = hash32(transaction.txid);
        const observation: Observation | undefined = indexed ? {} : undefined;
        const execute=()=>this.execute(transaction,txid,block.height,blockHash,context,observation);
        let result:ApplyResult|AgentKeyResult;
        if(delivery){
          const points=delivery.points(txIndex);
          const extracted=extractAibrcPayloadsFromOutputs(transaction.outputs);
          if(!points?.length || points.length!==transaction.inputCount ||
             points.some(p=>p===null) && (points.length!==1||txIndex!==0)){
            throw new AgentKeyEvidenceError("DELIVERY_INPUT_EVIDENCE_REQUIRED",txIndex);
          }
          const raw=extracted.recognizedMarkerCount===1 && extracted.payloads.length===1 &&
            extracted.payloads[0]![4]===DELIVERY_VERSION?extracted.payloads[0]!:null;
          const inputs=extracted.payloads.length?resolvedInputs(transaction):[];
          let agentResult:AgentKeyResult|undefined;
          const instruction=():ApplyResult=>{
            const applied=execute(); // UpgradeRequired aborts the entire staged block.
            if(!("operation" in applied))return applied;
            agentResult=applied;
            return {status:applied.status,reason:applied.reason as ReasonCode,
              ...(applied.operation==="transfer_for"&&applied.assetId?{assetId:applied.assetId}:{})};
          };
          const effect=settleDeliveries(this.#state.protocol,
            {txid,txIndex,blockHeight:block.height,inputs,outputs:[...transaction.outputs]},this.#state.network,
            points,key=>delivery.get(key),raw,instruction);
          const debit=effect.debit;
          delivery.record(txid,txIndex,effect,raw,debit?
            this.#state.hasActiveGrant(debit.owner,debit.assetId,block.height):undefined);
          result=agentResult??effect.result;
        }else result=execute();
        if (!observation || !("operation" in result)) return { txid, txIndex, result };
        const agentKeyEffect=indexedEffect(this.#state,block.height,result,observation);
        if(result.status==="APPLIED" && result.operation==="transfer_for"){
          const {height,expiry,grantE,asset}=observation.prior!;
          const locator=this.#state.protocol.assetsById.get(asset)!.locator;
          return {txid,txIndex,result,agentKeyEffect,
            paymentTerms:{height,expiry,grantE,locatorHeight:locator.blockHeight,locatorIndex:locator.txIndex}};
        }
        return {txid,txIndex,result,agentKeyEffect};
      }));
      return { status: "APPLIED", transactions: committed.value, rollback: committed.rollback };
    } catch (err) {
      if (err instanceof UpgradeRequired) return { status: "NEEDS_UPGRADE", reason: "UNKNOWN_VERSION", txIndex: err.txIndex };
      throw err;
    }
  }

  private execute(transaction: AgentKeyBlockTransaction, txid: string, height: number, blockHash: string,
    context: ProtocolClassificationContext & { namePolicy: NamePolicyContext }, observation?: Observation): ApplyResult | AgentKeyResult {
    if (!Array.isArray(transaction.outputs)) throw new AgentKeyEvidenceError("Missing verified outputs", transaction.txIndex);
    const outputs: TxOutputContext[] = [...transaction.outputs];
    if (outputs.some(output => !output || !scriptBytesKnown(output.scriptPubKeyHex))) throw new AgentKeyEvidenceError("Missing verified output");
    const extraction = extractAibrcPayloadsFromOutputs(outputs);
    const inputs = extraction.payloads.length ? resolvedInputs(transaction) : [];
    const tx = { txid, txIndex: transaction.txIndex, blockHeight: height, inputs, outputs };
    if (extraction.recognizedMarkerCount === 1 && extraction.payloads.length === 1 && this.#activation !== null && height >= this.#activation) {
      let parsed: ReturnType<typeof parseEnvelopeHeader>;
      try {
        parsed = parseEnvelopeHeader(extraction.payloads[0]!);
      } catch (err) {
        if (!(err instanceof ProtocolError)) throw err;
        return { status: "NO_OP", reason: err.reason };
      }
      if (parsed.network !== context.expectedNetwork) return { status: "NO_OP", reason: "UNKNOWN_NETWORK" };
      if (parsed.version === AGENT_KEY_WIRE_VERSION) return executeAgentKey(this.#state, parsed, tx, blockHash, observation);
    }
    const classified = classifyExtractedAibrcTransaction(extraction, context);
    if (classified.status === "NEEDS_UPGRADE") throw new UpgradeRequired(transaction.txIndex);
    if (classified.status !== "VALID") return { status: "NO_OP", reason: classified.reason };
    const instruction = classified.instruction!;
    return instruction.kind === "DEPLOY"
      ? applyDeploy(instruction, tx, this.#state.protocol, context.namePolicy)
      : applyTransfer(instruction, tx, this.#state.protocol);
  }
}
