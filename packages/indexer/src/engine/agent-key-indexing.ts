import type { DeliveryBlock } from "./delivery-block.js";
import { decodeBitcoinTransaction } from "@aibrc/protocol/decoder";
import {
  AgentKeyEvidenceError,
  AgentKeyProtocol,
  deriveInputSighashType,
  deriveAccountKey,
  extractAibrcPayloadsFromOutputs,
  decodeDeployStructure,
  decodeTransfer,
  decodeAgentKeyInstruction,
  encodeAssetLocator,
  type AgentKeyBlockTransaction,
} from "@aibrc/protocol";
import type { BlockTransaction, IndexerBlock } from "../core/types.js";
import type {
  OfflineTransactionMetadata,
  IndexedAssetRecord,
  IndexedTransferRecord,
  TransactionOutcome,
} from "./types.js";

type Prepared = { transaction: BlockTransaction; metadata: OfflineTransactionMetadata };

function verifiedInput({ transaction, metadata }: Prepared, delivery:boolean): AgentKeyBlockTransaction {
  const { inputs, outputs } = metadata.bitcoinTransactionContext;
  const normalized = outputs.map((o) => ({
    scriptPubKeyHex: o.scriptPubKeyHex,
    valueSats: BigInt(o.valueSats),
  }));
  if (metadata.payloadSource.kind !== "CANONICAL_OUTPUT_EXTRACTION")
    throw new AgentKeyEvidenceError("Missing verified outputs");
  const marked = extractAibrcPayloadsFromOutputs(normalized);
  let count = metadata.bitcoinTransactionContext.originalInputCount;
  let facts = inputs;
  if (transaction.rawHex !== undefined) {
    const raw = decodeBitcoinTransaction(transaction.rawHex);
    if (
      raw.txidDisplayBytes !== metadata.txidDisplayBytes ||
      raw.outputs.length !== normalized.length ||
      raw.outputs.some(
        (o, i) =>
          o.scriptPubKeyHex !== normalized[i]!.scriptPubKeyHex || o.valueSats !== normalized[i]!.valueSats,
      )
    )
      throw new AgentKeyEvidenceError("Raw transaction identity mismatch");
    count = raw.inputs.length;
    if(delivery && (metadata.deliveryPoints?.length!==count || raw.inputs.some((vin,i)=>{
      const point=metadata.deliveryPoints![i];
      return vin.txidDisplayBytes==="0".repeat(64)&&vin.vout===0xffffffff
        ?point!==null:point?.txidDisplayBytes!==vin.txidDisplayBytes||point.vout!==vin.vout;
    })))throw new AgentKeyEvidenceError("DELIVERY_INPUT_EVIDENCE_REQUIRED",metadata.txIndex);
    if (marked.payloads.length) {
      if (inputs.length !== count)
        throw new AgentKeyEvidenceError(
          "Missing ordinary prevout",
          metadata.txIndex,
          undefined,
          "MISSING_PREVOUT",
        );
      facts = inputs.map((prev, i) => {
        if (
          !prev ||
          typeof prev.prevoutScriptPubKeyHex !== "string" ||
          /[^0-9a-f]/i.test(prev.prevoutScriptPubKeyHex) ||
          prev.prevoutScriptPubKeyHex.length % 2
        )
          throw new AgentKeyEvidenceError("Missing ordinary prevout", metadata.txIndex, i, "MISSING_PREVOUT");
        const vin = raw.inputs[i]!;
        if (
          vin.txidDisplayBytes === "0".repeat(64) &&
          vin.vout === 0xffffffff &&
          prev.prevoutScriptPubKeyHex !== ""
        )
          throw new AgentKeyEvidenceError("Coinbase prevout mismatch");
        return {
          prevoutScriptPubKeyHex: prev.prevoutScriptPubKeyHex,
          sighashType: deriveInputSighashType(vin.witnessHex, prev.prevoutScriptPubKeyHex),
        };
      });
    }
  }
  // Non-RPC BlockSource implementations may already supply verified logical facts. Never infer
  // the original input count from the number of resolved prevouts.
  if(count===undefined && delivery && !marked.payloads.length)count=metadata.deliveryPoints?.length;
  if (count === undefined && marked.payloads.length)
    throw new AgentKeyEvidenceError("Missing original input count", metadata.txIndex);
  return {
    txid: metadata.txidDisplayBytes,
    txIndex: metadata.txIndex,
    inputs: facts,
    inputCount: count ?? 0,
    outputs: normalized,
  };
}

export function indexAgentKeyBlock(machine: AgentKeyProtocol, block: IndexerBlock, entries: Prepared[], delivery?:DeliveryBlock) {
  const transactions = entries.map(e=>verifiedInput(e,!!delivery));
  const points=new Map(entries.map(({metadata:m})=>[m.txIndex,m.deliveryPoints]));
  const executed = machine.applyIndexedBlock({ height: block.height, hash: block.hash, transactions },delivery?{
    points:i=>points.get(i),get:key=>delivery.get(key),record:(...args)=>delivery.record(...args)
  }:undefined);
  if (executed.status === "NEEDS_UPGRADE")
    return { status: "NEEDS_UPGRADE" as const, reason: executed.reason };
  const outcomes: TransactionOutcome[] = [],
    assets: IndexedAssetRecord[] = [],
    transfers: IndexedTransferRecord[] = [];
  for (const [i, entry] of executed.transactions.entries()) {
    const tx = transactions[i]!,
      result = entry.result;
    outcomes.push({
      txidDisplayBytes: entry.txid,
      txIndex: entry.txIndex,
      result,
      ...(entry.paymentTerms ? {paymentTerms:entry.paymentTerms} : {}),
      ...(entry.agentKeyEffect ? { agentKeyEffect: entry.agentKeyEffect } : {}),
    });
    if (
      result.status !== "APPLIED" ||
      !result.assetId ||
      ("operation" in result && result.operation !== "transfer_for")
    )
      continue;
    const wire = extractAibrcPayloadsFromOutputs(tx.outputs).payloads[0]!;
    if (wire[4] === 3) continue; // delivery credits never become deposit allocations
    if (wire[4] === 1 && wire[6] === 1) {
      const d = decodeDeployStructure(wire);
      const locator = { blockHeight: block.height, txIndex: tx.txIndex };
      assets.push({
        assetId: result.assetId,
        name: d.canonicalNameBytes.toString("utf8"),
        compactLocatorHex: encodeAssetLocator(locator).toString("hex"),
        locator,
        deployTxidDisplayBytes: tx.txid,
        deployHeight: block.height,
        deployTxIndex: tx.txIndex,
        deployerAccount: deriveAccountKey(tx.inputs![d.deployAuthInputIndex]!.prevoutScriptPubKeyHex),
        ownerAccount: deriveAccountKey(tx.outputs[d.ownerOutputIndex]!.scriptPubKeyHex),
        totalSupply: d.totalSupply,
      });
      continue;
    }
    const instruction = "operation" in result ? decodeAgentKeyInstruction(wire) : decodeTransfer(wire);
    if (!("allocations" in instruction)) throw Error("INVALID_APPLIED_TRANSFER");
    transfers.push({
      txidDisplayBytes: tx.txid,
      blockHeight: block.height,
      txIndex: tx.txIndex,
      assetId: result.assetId,
      senderAccount:
        "operation" in result
          ? result.debitedAccount!
          : deriveAccountKey(tx.inputs![instruction.authInputIndex]!.prevoutScriptPubKeyHex),
      allocations: instruction.allocations.map((a) => ({
        receiverAccount: deriveAccountKey(tx.outputs[a.receiverOutputIndex]!.scriptPubKeyHex),
        amount: a.amount,
      })),
    });
  }
  return { status: "PROCESSED" as const, outcomes, assets, transfers };
}
