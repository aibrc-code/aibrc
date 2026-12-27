import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { RollbackJournalEntry } from "../core/types.js";
import type { OfflineTransactionMetadata, SerializedEngineSnapshot } from "../engine/types.js";
import { decodeBitcoinTransaction } from "@aibrc/protocol/decoder";
import { decodeDelivery, type DeliveryInstruction } from "@aibrc/protocol";
import { decodeAgentKeyInstruction,type AgentKeyInstruction, decodeDeployStructure, decodeTransfer, deriveAccountKey, extractAibrcPayloadsFromOutputs, INPUT_AUTHORIZATION_RULE_ID, MAX_ALLOCATIONS, MAX_U128 } from "@aibrc/protocol";
import type { BlockOutcomeContract, RecipientTransferContract } from "../query/contracts.js";

import { GAP_PREFIX, gapKey, recordProjectionIncident, type ProjectionIncident } from "./projection-diagnostics.js";

export const QUERY_PROJECTION_VERSION = "2";
export const QUERY_PROJECTION_SCHEMA = `
  CREATE TABLE IF NOT EXISTS query_blocks(height INTEGER PRIMARY KEY, hash TEXT NOT NULL, transaction_count INTEGER NOT NULL,
    marked_transaction_count INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS query_outcomes(block_height INTEGER NOT NULL REFERENCES query_blocks(height) ON DELETE CASCADE,
    tx_index INTEGER NOT NULL, txid TEXT NOT NULL, record_json TEXT NOT NULL, input_evidence_hash TEXT NOT NULL DEFAULT '', PRIMARY KEY(block_height, tx_index));
  CREATE INDEX IF NOT EXISTS query_outcomes_txid_idx ON query_outcomes(txid);
  CREATE TABLE IF NOT EXISTS recipient_transfers(block_height INTEGER NOT NULL REFERENCES query_blocks(height) ON DELETE CASCADE,
    tx_index INTEGER NOT NULL, allocation_index INTEGER NOT NULL, asset_id TEXT NOT NULL, recipient_account TEXT NOT NULL,
    record_json TEXT NOT NULL, PRIMARY KEY(block_height, tx_index, allocation_index));
  CREATE INDEX IF NOT EXISTS recipient_transfer_scope_idx ON recipient_transfers(asset_id, recipient_account, block_height, tx_index, allocation_index);
  CREATE INDEX IF NOT EXISTS transfers_height_idx ON transfers(block_height, tx_index, txid);
`;

/** Shape migration only: old rows remain unavailable until save rebuilds positive v2 evidence. */
export function ensureQueryProjectionColumns(db: DatabaseSync): void {
  const hasColumn = (table: string, column: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((row) => row.name === column);
  if (!hasColumn("query_blocks", "marked_transaction_count")) db.exec("ALTER TABLE query_blocks ADD COLUMN marked_transaction_count INTEGER NOT NULL DEFAULT 0");
  if (!hasColumn("query_outcomes", "input_evidence_hash")) db.exec("ALTER TABLE query_outcomes ADD COLUMN input_evidence_hash TEXT NOT NULL DEFAULT ''");
}

/** Separate stored commitment catches contradictory/tampered JSON without retaining raw transactions. */
export function queryOutcomeEvidenceHash(record: BlockOutcomeContract): string {
  return createHash("sha256").update(JSON.stringify([record.blockHeight, record.blockHash, record.txIndex, record.txidDisplayBytes, record.result,
    record.recognizedMarkerCount, record.inputCount,
    record.inputEvidence, record.inputOutpoints, record.authorizationEvidence, record.authInputIndex, record.authInputOutpoint])).digest("hex");
}

function rawEvidence(transaction: RollbackJournalEntry["block"]["transactions"][number], metadata: OfflineTransactionMetadata) {
  if (!transaction.rawHex) return null;
  try {
    const decoded = decodeBitcoinTransaction(transaction.rawHex);
    const extraction = extractAibrcPayloadsFromOutputs(decoded.outputs);
    // The real raw-block adapter omits resolved input context for malformed-only
    // markers (no payload). Txid + all outputs still positively bind raw inputs;
    // this exception cannot select an authority or accept valid-payload mismatches.
    const malformedWithoutResolvedInputs = extraction.malformedMarkerCount > 0 && extraction.payloads.length === 0
      && metadata.bitcoinTransactionContext.inputs.length === 0;
    // Metadata has prevout scripts/sighashes, not outpoints. Computed raw txid
    // binds every original outpoint; input count and all outputs bind its context.
    if (decoded.txidDisplayBytes !== transaction.txid || decoded.txidDisplayBytes !== metadata.txidDisplayBytes
      || (decoded.inputs.length !== metadata.bitcoinTransactionContext.inputs.length && !malformedWithoutResolvedInputs)
      || decoded.outputs.length !== metadata.bitcoinTransactionContext.outputs.length
      || !decoded.outputs.every((output, index) => output.scriptPubKeyHex === metadata.bitcoinTransactionContext.outputs[index]!.scriptPubKeyHex
        && output.valueSats === BigInt(metadata.bitcoinTransactionContext.outputs[index]!.valueSats))) return null;
    return decoded;
  } catch { return null; }
}

type Block = RollbackJournalEntry["block"];
type Outcome = SerializedEngineSnapshot["lastBlockOutcomes"][number];
type MarkedTransaction = {
  transaction: Block["transactions"][number];
  metadata: OfflineTransactionMetadata;
  recognizedMarkerCount: number;
  outcome: Outcome;
};
const isHash = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
function matchesAccount(script: string, account: string): boolean {
  return (
    typeof script === "string" && /^(?:[a-f0-9]{2})+$/i.test(script) && deriveAccountKey(script) === account
  );
}

function collectMarkedTransactions(block: Block, outcomes: readonly Outcome[]): MarkedTransaction[] | ProjectionIncident {
  const mismatch = (reason: string, txid?: string): ProjectionIncident => ({
    height: block.height, blockHash: block.hash, txid: isHash(txid) ? txid : null, reason,
  });
  if (!Array.isArray(outcomes) || outcomes.length !== block.transactions.length)
    return mismatch("SQLITE_QUERY_BLOCK_OUTCOMES_MISMATCH");

  const seenTxids = new Set<string>();
  const marked: MarkedTransaction[] = [];
  for (const [index, transaction] of block.transactions.entries()) {
    const outcome = outcomes[index];
    const metadata = transaction?.metadata as Partial<OfflineTransactionMetadata> | undefined;
    if (!transaction || !metadata || !outcome)
      return mismatch("SQLITE_QUERY_TRANSACTION_CONTEXT_INVALID", transaction?.txid);
    if (metadata.txIndex !== index || outcome.txIndex !== index ||
        metadata.txidDisplayBytes !== transaction.txid || outcome.txidDisplayBytes !== transaction.txid ||
        seenTxids.has(transaction.txid))
      return mismatch("SQLITE_QUERY_TRANSACTION_POSITION_MISMATCH", transaction.txid);
    seenTxids.add(transaction.txid);

    const context = metadata.bitcoinTransactionContext;
    if (metadata.inputAuthorizationRuleId !== INPUT_AUTHORIZATION_RULE_ID ||
        metadata.payloadSource?.kind !== "CANONICAL_OUTPUT_EXTRACTION" ||
        !Array.isArray(context?.inputs) || !Array.isArray(context.outputs) ||
        context.outputs.some(row => !row || typeof row.scriptPubKeyHex !== "string") ||
        (outcome.result?.status !== "APPLIED" && outcome.result?.status !== "NO_OP"))
      return mismatch("SQLITE_QUERY_TRANSACTION_CONTEXT_INVALID", transaction.txid);

    const extraction = extractAibrcPayloadsFromOutputs(context.outputs);
    if (extraction.recognizedMarkerCount === 0 && outcome.result.status === "APPLIED")
      return mismatch("SQLITE_QUERY_APPLIED_INSTRUCTION_UNKNOWN", transaction.txid);
    if (extraction.recognizedMarkerCount > 0) {
      marked.push({ transaction, metadata: metadata as OfflineTransactionMetadata, outcome,
        recognizedMarkerCount: extraction.recognizedMarkerCount });
    }
  }
  return marked;
}

function projectMarkedBlock(
  db: DatabaseSync,
  block: Block,
  marked: readonly MarkedTransaction[],
): ProjectionIncident | null {
  // Validate the FULL original 0..N-1 processing chain before filtering rows.
  // Persisted marked tx indexes can be sparse; unmarked transactions have no row.
  db.prepare(
    "INSERT INTO query_blocks(height, hash, transaction_count, marked_transaction_count) VALUES(?, ?, ?, ?)",
  ).run(block.height, block.hash, block.transactions.length, marked.length);
  const outcomeInsert = db.prepare(
    "INSERT INTO query_outcomes(block_height, tx_index, txid, record_json, input_evidence_hash) VALUES(?, ?, ?, ?, ?)",
  );
  const allocationInsert = db.prepare(
    "INSERT INTO recipient_transfers(block_height, tx_index, allocation_index, asset_id, recipient_account, record_json) VALUES(?, ?, ?, ?, ?, ?)",
  );
  for (const { transaction, metadata, recognizedMarkerCount, outcome } of marked) {
    const decoded = rawEvidence(transaction, metadata);
    let authInputIndex: number | null = null;
    let authInputOutpoint: BlockOutcomeContract["authInputOutpoint"] = null;
    const extraction = decoded
      ? extractAibrcPayloadsFromOutputs(decoded.outputs)
      : outcome.result.status === "APPLIED"
        ? extractAibrcPayloadsFromOutputs(metadata.bitcoinTransactionContext.outputs)
        : null;
    const agent="operation" in outcome.result?outcome.result:undefined;
    let delegated:AgentKeyInstruction|undefined;
    let instruction: ReturnType<typeof decodeTransfer> | Extract<AgentKeyInstruction,{operation:"transfer_for"}> | undefined;
    let deployment: ReturnType<typeof decodeDeployStructure> | undefined;
    let delivery: DeliveryInstruction | undefined;
    if (extraction?.recognizedMarkerCount === 1 && extraction.payloads.length === 1) {
      try {
        instruction = decodeTransfer(extraction.payloads[0]!);
      } catch {
        try {
          deployment = decodeDeployStructure(extraction.payloads[0]!);
        } catch {
          const bytes=extraction.payloads[0]!;
          if (agent && bytes[4]===2 && outcome.result.status==="APPLIED") {
            try {
              delegated=decodeAgentKeyInstruction(bytes);
              if(delegated.operation==="transfer_for")instruction=delegated;
            } catch { /* An undecodable APPLIED operation will be quarantined below. */ }
          }
          if (bytes[4]===3 && outcome.result.status==="APPLIED" && metadata.deliveryPoints) {
            try { delivery=decodeDelivery(bytes,bytes[5]!); } catch { /* Unknown instruction. */ }
          }
        }
      }
    }
    // Only verified raw input positions can authorize a receipt.
    if (decoded) {
      authInputIndex = delegated?.authInputIndex ?? instruction?.authInputIndex ?? deployment?.deployAuthInputIndex ??
        (delivery?.kind==="CREATE"?delivery.authVin:null);
      const input = authInputIndex === null ? undefined : decoded.inputs[authInputIndex];
      if (input) authInputOutpoint = { txidDisplayBytes: input.txidDisplayBytes, vout: input.vout };
      else authInputIndex = null;
    }
    const record: BlockOutcomeContract = {
      blockHeight: block.height,
      blockHash: block.hash,
      txidDisplayBytes: outcome.txidDisplayBytes,
      txIndex: outcome.txIndex,
      recognizedMarkerCount,
      inputCount: decoded?.inputs.length ?? null,
      inputOutpoints: decoded
        ? decoded.inputs.map((input) => ({ txidDisplayBytes: input.txidDisplayBytes, vout: input.vout }))
        : null,
      inputEvidence: decoded ? "COMPLETE" : "UNKNOWN",
      authInputIndex,
      authInputOutpoint,
      authorizationEvidence: authInputOutpoint ? "COMPLETE" : "UNKNOWN",
      result: agent?{status:agent.status,reason:agent.reason,
        ...(agent.operation==="transfer_for" && agent.assetId?{assetId:agent.assetId}:{})}
        : {status:outcome.result.status as "APPLIED"|"NO_OP",reason:outcome.result.reason,
          ...(outcome.result.assetId?{assetId:outcome.result.assetId}:{})},
    };
    outcomeInsert.run(
      block.height,
      outcome.txIndex,
      outcome.txidDisplayBytes,
      JSON.stringify(record),
      queryOutcomeEvidenceHash(record),
    );
    if (outcome.result.status !== "APPLIED") continue;
    const mismatch = (reason: string): ProjectionIncident => ({
      height: block.height,
      blockHash: block.hash,
      txid: outcome.txidDisplayBytes,
      reason,
    });
    const transferRow = db
      .prepare(
        "SELECT asset_id,record_json FROM transfers WHERE txid = ? AND block_height = ? AND tx_index = ?",
      )
      .get(outcome.txidDisplayBytes, block.height, outcome.txIndex) as
      { asset_id: string; record_json: string } | undefined;
    if(agent && (!delegated || delegated.operation!==agent.operation))return mismatch("SQLITE_QUERY_APPLIED_INSTRUCTION_UNKNOWN");
    if (!transferRow) {
      if(delegated && delegated.operation!=="transfer_for")continue;
      if (delivery && delivery.assetId===outcome.result.assetId) continue; // D is never a deposit allocation.
      if (instruction) return mismatch("SQLITE_QUERY_APPLIED_TRANSFER_MISSING");
      if (!deployment) return mismatch("SQLITE_QUERY_APPLIED_INSTRUCTION_UNKNOWN");
      continue;
    }
    if (!instruction)
      return mismatch(
        deployment ? "SQLITE_QUERY_UNEXPECTED_TRANSFER_ROW" : "SQLITE_QUERY_APPLIED_INSTRUCTION_UNKNOWN",
      );
    let transfer: SerializedEngineSnapshot["transferRecords"][number];
    try {
      transfer = JSON.parse(transferRow.record_json);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return mismatch("SQLITE_QUERY_TRANSFER_RECORD_INVALID");
    }
    if (
      !transfer ||
      transfer.txidDisplayBytes !== outcome.txidDisplayBytes ||
      transfer.blockHeight !== block.height ||
      transfer.txIndex !== outcome.txIndex ||
      !isHash(transfer.senderAccount) ||
      !isHash(transfer.assetId) ||
      !Array.isArray(transfer.allocations) ||
      transfer.allocations.length < 1 ||
      transfer.allocations.length > MAX_ALLOCATIONS ||
      !transfer.allocations.every(
        (row) =>
          row &&
          isHash(row.receiverAccount) &&
          typeof row.amount === "string" &&
          /^[1-9][0-9]{0,38}$/.test(row.amount) &&
          BigInt(row.amount) <= MAX_U128,
      )
    )
      return mismatch("SQLITE_QUERY_TRANSFER_RECORD_INVALID");
    if (transfer.assetId !== outcome.result.assetId || transfer.assetId !== transferRow.asset_id) {
      return mismatch("SQLITE_QUERY_TRANSFER_ASSET_MISMATCH");
    }
    const { inputs, outputs } = metadata.bitcoinTransactionContext;
    const contextInput = inputs[instruction.authInputIndex];
    if (
      !contextInput ||
      (agent ? (!agent.signingAccount || agent.debitedAccount!==transfer.senderAccount ||
        delegated?.operation!=="transfer_for" || delegated.grantId!==agent.grantId ||
        !matchesAccount(contextInput.prevoutScriptPubKeyHex,agent.signingAccount))
        : !matchesAccount(contextInput.prevoutScriptPubKeyHex, transfer.senderAccount)) ||
      transfer.allocations.length !== instruction.allocations.length ||
      !instruction.allocations.every((allocation, index) => {
        const output = outputs[allocation.receiverOutputIndex];
        const settled = transfer.allocations[index]!;
        return (
          output &&
          matchesAccount(output.scriptPubKeyHex, settled.receiverAccount) &&
          allocation.amount.toString() === settled.amount
        );
      })
    )
      return mismatch("SQLITE_QUERY_TRANSFER_EFFECT_MISMATCH");
    let receiptAuthIndex: number | null = null;
    let receiptAuthOutpoint: RecipientTransferContract["authInputOutpoint"] = null;
    if (decoded && authInputOutpoint && "operation" in instruction) {
      receiptAuthIndex=instruction.authInputIndex;
      receiptAuthOutpoint=authInputOutpoint;
    } else if (decoded && authInputOutpoint && "assetLocator" in instruction) {
      const locator = db.prepare("SELECT asset_id FROM locators WHERE locator_key = ?")
        .get(`${instruction.assetLocator.blockHeight}:${instruction.assetLocator.txIndex}`);
      if (locator && locator.asset_id !== transfer.assetId)
        return mismatch("SQLITE_QUERY_TRANSFER_ASSET_MISMATCH");
      if (locator) {
        receiptAuthIndex = instruction.authInputIndex;
        receiptAuthOutpoint = authInputOutpoint;
      }
    }
    transfer.allocations.forEach((allocation, allocationIndex) => {
      const allocationRecord: Omit<
        RecipientTransferContract,
        "inputCount" | "inputOutpoints" | "inputEvidence"
      > = {
        txidDisplayBytes: transfer.txidDisplayBytes,
        blockHeight: block.height,
        blockHash: block.hash,
        txIndex: transfer.txIndex,
        allocationIndex,
        assetId: transfer.assetId,
        senderAccount: transfer.senderAccount,
        recipientAccount: allocation.receiverAccount,
        amount: allocation.amount,
        authInputIndex: receiptAuthIndex,
        authInputOutpoint: receiptAuthOutpoint,
        identityEvidence: receiptAuthOutpoint ? "COMPLETE" : "UNKNOWN",
      };
      allocationInsert.run(
        block.height,
        transfer.txIndex,
        allocationIndex,
        transfer.assetId,
        allocation.receiverAccount,
        JSON.stringify(allocationRecord),
      );
    });
  }
  return null;
}

// Standalone offline callers can still open an existing store by its recorded identity.
function storedActivationHeight(db: DatabaseSync): number {
  const value = db.prepare("SELECT value FROM metadata WHERE key='activation_height'").get()?.value;
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error("SQLITE_QUERY_ACTIVATION_MISSING");
  return Number(value);
}

/** Derived query state only; retains neither raw blocks nor extra undo tokens. */
export function syncQueryProjection(
  db: DatabaseSync, engine: SerializedEngineSnapshot, entries: readonly RollbackJournalEntry[], cursorHeight: number,
  options: {
    activationHeight?: number;
    appendFaults?: ReadonlyMap<number, ProjectionIncident>;
    unanchored?: ReadonlySet<number>;
    replayedHash?: string;
  } = {},
): ProjectionIncident[] {
  const warnings: ProjectionIncident[] = [];
  db.prepare("DELETE FROM query_blocks WHERE height > ?").run(cursorHeight);
  db.prepare("DELETE FROM metadata WHERE key GLOB ? AND key > ?").run(GAP_PREFIX + "*", gapKey(cursorHeight));
  const activationHeight = options.activationHeight ?? storedActivationHeight(db);
  const prior = db.prepare("SELECT value FROM metadata WHERE key='query_complete_through_height'").get() as { value: string } | undefined;
  let completeThrough = prior && /^(0|[1-9][0-9]*)$/.test(prior.value) && Number.isSafeInteger(Number(prior.value))
    ? Math.min(Number(prior.value), cursorHeight) : activationHeight - 1;
  // Only consecutive blocks positively validated by this writer extend the
  // prefix. Missing older evidence never becomes complete because READY is set.
  const markComplete = (height: number) => { if (height === completeThrough + 1) completeThrough = height; };
  const sorted = [...entries].sort((a, b) => a.block.height - b.block.height);
  const gaps = new Map<string, string>();
  if (sorted.length) {
    const rows = db.prepare("SELECT key,value FROM metadata WHERE key BETWEEN ? AND ?")
      .all(gapKey(sorted[0]!.block.height), gapKey(sorted.at(-1)!.block.height));
    for (const row of rows) gaps.set(String(row.key), String(row.value));
  }
  const forgetBlock = db.prepare("DELETE FROM query_blocks WHERE height = ?");
  const holdUnanchored = (height: number) => {
    forgetBlock.run(height);
    completeThrough = Math.min(completeThrough, height - 1);
    db.prepare(`INSERT INTO metadata(key,value) VALUES(?,'unanchored') ON CONFLICT(key)
      DO UPDATE SET value=metadata.value || '/replay' WHERE length(metadata.value)=64`).run(gapKey(height));
    gaps.set(gapKey(height),"unanchored");
  };
  const quarantine = (fault: ProjectionIncident, replayOnly = false) => {
    // A legacy exact lookup follows the stored transfer position. On a bad block,
    // also withhold any conflicting heights at which its original txids were filed.
    // Inspect only this block, using the txid primary key, even when the first
    // failing transaction was a different sibling. No history-wide scan.
    const relatedHeights = new Set<number>();
    const entry = sorted.find(e => e.block.height === fault.height && e.block.hash === fault.blockHash);
    if (entry) {
      const position = db.prepare("SELECT block_height FROM transfers WHERE txid=?");
      for (const tx of entry.block.transactions) {
        if (!tx || !isHash(tx.txid)) continue;
        const stored = position.get(tx.txid)?.block_height;
        if (typeof stored === "number" && stored !== fault.height && stored >= activationHeight && stored <= cursorHeight) {
          relatedHeights.add(stored);
        }
      }
    }
    for (const height of relatedHeights) holdUnanchored(height);
    if (relatedHeights.size) fault = {...fault, relatedHeights:[...relatedHeights].sort((a,b)=>a-b)};
    forgetBlock.run(fault.height); // Both kinds of partial evidence cascade away before the canonical commit.
    completeThrough = Math.min(completeThrough, fault.height - 1);
    if (recordProjectionIncident(db, fault, replayOnly)) warnings.push(fault);
  };
  for (const height of options.unanchored ?? []) holdUnanchored(height);
  for (const fault of options.appendFaults?.values() ?? []) quarantine(fault, true);
  for (let i = 0; i < sorted.length; i += 1) {
    const entry = sorted[i]!;
    const block = entry.block;
    const gap = gaps.get(gapKey(block.height));
    if (options.appendFaults?.has(block.height) || options.unanchored?.has(block.height) ||
        ((gap === block.hash + "/replay" || gap === "unanchored") && options.replayedHash !== block.hash)) continue;
    const existing = db.prepare("SELECT hash FROM query_blocks WHERE height = ?").get(block.height) as { hash:string } | undefined;
    if ((gap || !existing || existing.hash !== block.hash) && block.height <= completeThrough) completeThrough = block.height - 1;
    const after = (sorted[i + 1]?.undoToken ?? engine) as SerializedEngineSnapshot;
    if (after?.canonicalTip?.height !== block.height || after.canonicalTip.hash !== block.hash
      || after.inputAuthorizationRuleId !== INPUT_AUTHORIZATION_RULE_ID) {
      quarantine({ height: block.height, blockHash: block.hash, txid: null, reason: "SQLITE_QUERY_BLOCK_CONTEXT_MISMATCH" });
      continue;
    }
    // Only the previously positively validated prefix may reuse immutable rows.
    // A mere metadata key (including activation-1 from an earlier upgrade save)
    // is not evidence: rows beyond the prefix are fully rebuilt and revalidated.
    if (existing?.hash === block.hash && block.height <= completeThrough) continue;
    forgetBlock.run(block.height);
    const marked = collectMarkedTransactions(block, after.lastBlockOutcomes);
    const fault = Array.isArray(marked) ? projectMarkedBlock(db, block, marked) : marked;
    if (fault) { quarantine(fault); continue; }
    if (gap) db.prepare("DELETE FROM metadata WHERE key = ?").run(gapKey(block.height));
    markComplete(block.height);
  }
  db.prepare("INSERT INTO metadata(key,value) VALUES('query_complete_through_height',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(completeThrough.toString());
  return warnings;
}
