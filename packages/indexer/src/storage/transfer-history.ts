import {isDeepStrictEqual} from 'node:util';
import type {DatabaseSync} from 'node:sqlite';
import {MAX_ALLOCATIONS, MAX_U128} from "@aibrc/protocol";
import {queryOutcomeEvidenceHash} from "./query-projection.js";
import type {BlockOutcomeContract} from "../query/contracts.js";
import {hasProjectionGap, ProjectionCoverageUnknownError} from './projection-diagnostics.js';
import type {BlockTransferDelta,IndexerBlock,IndexerSnapshot} from '../core/index.js';
import {assertEngineSnapshotAuthorizationRule,type IndexedTransferRecord,type SerializedEngineSnapshot} from '../engine/index.js';
import type {TransferPageContract,TransferQuery} from '../query/contracts.js';

export type StoredTransfer = SerializedEngineSnapshot['transferRecords'][number];
export interface TransferRow {txid:string;block_height:number;tx_index:number;asset_id:string;record_json:string}

export const TRANSFER_HISTORY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS transfer_accounts(
    txid TEXT NOT NULL REFERENCES transfers(txid) ON DELETE CASCADE,
    account_key TEXT NOT NULL, asset_id TEXT NOT NULL, block_height INTEGER NOT NULL, tx_index INTEGER NOT NULL,
    PRIMARY KEY(txid,account_key)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS transfer_accounts_account_position_idx
    ON transfer_accounts(account_key,block_height,tx_index,txid);
  CREATE INDEX IF NOT EXISTS transfer_accounts_scope_position_idx
    ON transfer_accounts(account_key,asset_id,block_height,tx_index,txid);
  CREATE INDEX IF NOT EXISTS transfers_asset_position_idx ON transfers(asset_id,block_height,tx_index,txid);
  CREATE TABLE IF NOT EXISTS block_state_hashes(height INTEGER PRIMARY KEY,block_hash TEXT NOT NULL,state_hash TEXT NOT NULL);
`;

export function currentEngineSnapshot(engine:SerializedEngineSnapshot):SerializedEngineSnapshot {
  assertEngineSnapshotAuthorizationRule(engine);
  // Preserve the sole unmarked, preactivation empty-bootstrap compatibility
  // case. A storage-format change must never manufacture authority evidence.
  return {...engine,schemaVersion:2,transferRecords:[]};
}
export function currentSnapshot(snapshot:IndexerSnapshot):IndexerSnapshot {
  return {...snapshot,schemaVersion:2,engineState:currentEngineSnapshot(snapshot.engineState as SerializedEngineSnapshot),
    rollbackEntries:snapshot.rollbackEntries.map(entry=>({...entry,undoToken:currentEngineSnapshot(entry.undoToken as SerializedEngineSnapshot)}))};
}

/** Conversion only: finish the complete SELECT before any same-table writes. */
export function assertLegacyHistoryMatches(db:DatabaseSync,records:readonly StoredTransfer[]):void {
  const sorted=[...records].sort((a,b)=>a.txidDisplayBytes<b.txidDisplayBytes?-1:a.txidDisplayBytes>b.txidDisplayBytes?1:0);
  let index=0;
  for(const value of db.prepare('SELECT txid,block_height,tx_index,asset_id,record_json FROM transfers ORDER BY txid').iterate()){
    const row=value as unknown as TransferRow,expected=sorted[index++];
    if(!expected||expected.txidDisplayBytes!==row.txid||expected.blockHeight!==row.block_height||expected.txIndex!==row.tx_index
      ||expected.assetId!==row.asset_id||!isDeepStrictEqual(JSON.parse(row.record_json),expected))throw Error('INDEXER_V1_UPGRADE_TRANSFER_MISMATCH');
  }
  if(index!==sorted.length||new Set(sorted.map(row=>row.txidDisplayBytes)).size!==sorted.length)throw Error('INDEXER_V1_UPGRADE_TRANSFER_MISMATCH');
}

function accountWriter(
  db: DatabaseSync,
  onConflict?: (txid: string, reason: string) => void,
): (record: StoredTransfer) => void {
  const insert =
    db.prepare(`INSERT INTO transfer_accounts(txid,account_key,asset_id,block_height,tx_index) VALUES(?,?,?,?,?)
    ON CONFLICT(txid,account_key) DO NOTHING`);
  return (record) => {
    const accounts = new Set([record.senderAccount, ...record.allocations.map((row) => row.receiverAccount)]);
    for (const account of accounts) {
      try {
        if (
          insert.run(record.txidDisplayBytes, account, record.assetId, record.blockHeight, record.txIndex)
            .changes
        )
          continue;
      } catch (error) {
        // Only a native FK failure with a positively absent parent is the
        // known missing-history case. Full, I/O, unrelated constraints, etc. propagate.
        if (
          !onConflict ||
          !(error instanceof Error) ||
          (error as { errcode?: number }).errcode !== 787 ||
          db.prepare("SELECT 1 FROM transfers WHERE txid=?").get(record.txidDisplayBytes)
        )
          throw error;
        onConflict(record.txidDisplayBytes, "SQLITE_QUERY_APPLIED_TRANSFER_MISSING");
        return;
      }
      if (!onConflict) throw Error("INDEXER_V1_UPGRADE_TRANSFER_MISMATCH");
      onConflict(record.txidDisplayBytes, "SQLITE_QUERY_TRANSFER_ACCOUNT_MISMATCH");
    }
  };
}
export function rebuildTransferAccounts(db: DatabaseSync): void {
  db.exec("DELETE FROM transfer_accounts");
  const storeAccounts = accountWriter(db);
  // The source table is not mutated in this loop. Account rows never assert
  // coverage/input evidence and cannot manufacture a recipient receipt.
  for (const row of db
    .prepare("SELECT record_json FROM transfers ORDER BY block_height,tx_index,txid")
    .iterate()) {
    storeAccounts(JSON.parse(row.record_json as string) as StoredTransfer);
  }
}
function hasOriginalAt(row: Record<string, unknown>, txid: string, height: number, hash: string): boolean {
  let outcome: BlockOutcomeContract;
  try {
    outcome = JSON.parse(String(row.record_json));
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
  return (
    !!outcome &&
    outcome.txidDisplayBytes === txid &&
    outcome.blockHeight === height &&
    outcome.blockHash === hash &&
    outcome.inputEvidence === "COMPLETE" &&
    queryOutcomeEvidenceHash(outcome) === row.input_evidence_hash
  );
}

/** Consult original positions only on an actual primary-key collision. A
 * genuinely repeated canonical Bitcoin txid cannot be applied a second time. */
function conflictingCoordinate(
  db: DatabaseSync,
  row: Record<string, unknown>,
  block: IndexerBlock,
  txid: string,
  txIndex: number,
) {
  const height = Number(row.block_height);
  if (height === block.height) {
    if (row.tx_index !== txIndex && block.transactions.filter((tx) => tx.txid === txid).length > 1)
      throw Error("DUPLICATE_INDEXED_TRANSFER_TXID");
    return { height, hash: block.hash };
  }
  const retained = db.prepare("SELECT hash,block_json FROM canonical_blocks WHERE height=?").get(height);
  if (retained) {
    let original: IndexerBlock | undefined;
    try {
      original = JSON.parse(String(retained.block_json));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (
      original?.height === height &&
      original.hash === retained.hash &&
      Array.isArray(original.transactions)
    ) {
      if (original.transactions.some((tx) => tx?.txid === txid))
        throw Error("DUPLICATE_INDEXED_TRANSFER_TXID");
      return { height, hash: original.hash };
    }
  }
  const anchor = db.prepare("SELECT block_hash FROM block_state_hashes WHERE height=?").get(height);
  const covered = db.prepare("SELECT hash FROM query_blocks WHERE height=?").get(height);
  if (covered && (!anchor || anchor.block_hash === covered.hash)) {
    const earlier = db
      .prepare(
        "SELECT record_json,input_evidence_hash FROM query_outcomes WHERE block_height=? AND txid=? LIMIT 1",
      )
      .get(height, txid);
    if (earlier && hasOriginalAt(earlier, txid, height, String(covered.hash)))
      throw Error("DUPLICATE_INDEXED_TRANSFER_TXID");
  }
  // Imported pre-retention history may have no independent hash at that height.
  // Preserve the row, withhold both proofs, and never manufacture an old block hash.
  const hash = anchor?.block_hash ?? covered?.hash;
  return { height, hash: typeof hash === "string" ? hash : null };
}

export function appendTransfers(
  db: DatabaseSync,
  cursorHeight: number,
  delta: BlockTransferDelta | undefined,
  block: IndexerBlock | undefined,
  outcomes: SerializedEngineSnapshot["lastBlockOutcomes"],
  flag: (txid: string | null, reason: string, earlier?: { height: number; hash: string | null }) => void,
): number {
  let changes = Number(db.prepare("DELETE FROM transfers WHERE block_height > ?").run(cursorHeight).changes);
  if (!delta) return changes;
  if (!block || delta.block.height !== cursorHeight || block.hash !== delta.block.hash) {
    flag(
      (delta.transfers[0] as IndexedTransferRecord | undefined)?.txidDisplayBytes ?? null,
      "SQLITE_EXACT_TRANSFER_IDENTITY_MISMATCH",
    );
    return changes;
  }
  const insert = db.prepare(
    "INSERT INTO transfers(txid,block_height,tx_index,asset_id,record_json) VALUES(?,?,?,?,?) ON CONFLICT(txid) DO NOTHING",
  );
  const storeAccounts = accountWriter(db, flag);
  let sparseOutcomes: Map<number, (typeof outcomes)[number]> | undefined;
  for (const raw of delta.transfers) {
    const transfer = raw as IndexedTransferRecord;
    let outcome = transfer && outcomes[transfer.txIndex];
    if (transfer && outcome?.txIndex !== transfer.txIndex) {
      sparseOutcomes ??= new Map(outcomes.filter(Boolean).map((item) => [item.txIndex, item]));
      outcome = sparseOutcomes.get(transfer.txIndex);
    }
    if (
      !transfer ||
      !outcome ||
      transfer.blockHeight !== cursorHeight ||
      outcome.txidDisplayBytes !== transfer.txidDisplayBytes ||
      outcome.result?.status !== "APPLIED"
    ) {
      flag(transfer?.txidDisplayBytes ?? null, "SQLITE_EXACT_TRANSFER_IDENTITY_MISMATCH");
      continue;
    }
    if (
      !/^[0-9a-f]{64}$/.test(transfer.assetId) ||
      !/^[0-9a-f]{64}$/.test(transfer.senderAccount) ||
      !Array.isArray(transfer.allocations) ||
      !transfer.allocations.length ||
      transfer.allocations.length > MAX_ALLOCATIONS ||
      !transfer.allocations.every(
        (row) =>
          row &&
          /^[0-9a-f]{64}$/.test(row.receiverAccount) &&
          typeof row.amount === "bigint" &&
          row.amount > 0n &&
          row.amount <= MAX_U128,
      )
    ) {
      flag(transfer.txidDisplayBytes, "SQLITE_QUERY_TRANSFER_RECORD_INVALID");
      continue;
    }
    const record: StoredTransfer = {
      ...transfer,
      allocations: transfer.allocations.map((row) => ({
        receiverAccount: row.receiverAccount,
        amount: row.amount.toString(),
      })),
    };
    const written = Number(
      insert.run(
        record.txidDisplayBytes,
        record.blockHeight,
        record.txIndex,
        record.assetId,
        JSON.stringify(record),
      ).changes,
    );
    if (!written) {
      const prior = db
        .prepare("SELECT block_height,tx_index FROM transfers WHERE txid=?")
        .get(record.txidDisplayBytes);
      if (!prior) {
        flag(record.txidDisplayBytes, "SQLITE_QUERY_APPLIED_TRANSFER_MISSING");
        continue;
      }
      const earlier = conflictingCoordinate(db, prior, block, record.txidDisplayBytes, record.txIndex);
      // Preserve the original stored row. Neither disputed location can supply a proof before replay.
      flag(record.txidDisplayBytes, "SQLITE_QUERY_DUPLICATE_TRANSFER_DELTA", earlier);
      flag(record.txidDisplayBytes, "SQLITE_QUERY_DUPLICATE_TRANSFER_DELTA");
      continue;
    }
    changes += written;
    storeAccounts(record);
  }
  return changes;
}

/** Uses hashes the engine already produced. There is no extra state hashing. */
export function storeBlockStateHashes(db:DatabaseSync,snapshot:IndexerSnapshot,activationHeight:number,seedUndo=false):void {
  db.prepare('DELETE FROM block_state_hashes WHERE height > ?').run(snapshot.cursor.height);
  const insert=db.prepare(`INSERT INTO block_state_hashes(height,block_hash,state_hash) VALUES(?,?,?)
    ON CONFLICT(height) DO UPDATE SET block_hash=excluded.block_hash,state_hash=excluded.state_hash
    WHERE block_state_hashes.block_hash IS NOT excluded.block_hash OR block_state_hashes.state_hash IS NOT excluded.state_hash`);
  const put=(engine:SerializedEngineSnapshot)=>{
    if(engine.canonicalTip&&engine.canonicalTip.height>=activationHeight&&engine.canonicalTip.height<=snapshot.cursor.height)
      insert.run(engine.canonicalTip.height,engine.canonicalTip.hash,engine.stateHash);
  };
  if(seedUndo)for(const entry of snapshot.rollbackEntries)put(entry.undoToken as SerializedEngineSnapshot);
  put(snapshot.engineState as SerializedEngineSnapshot);
}

export function transferPage(db:DatabaseSync,query:TransferQuery,decode:(row:TransferRow)=>IndexedTransferRecord):TransferPageContract {
  const limit=query.limit??50;
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw Error('Transfer query limit must be 1-100.');
  const asset=query.assetId||null,account=query.accountKey||null;
  let after:readonly [number,number,string]|null=null;
  if(query.cursor){
    const parts=query.cursor.split(':');
    const row=parts.length===3?db.prepare('SELECT txid,block_height,tx_index,asset_id FROM transfers WHERE txid=?').get(parts[2]!):undefined;
    const included=row&&(!asset||asset===row.asset_id)&&(!account||db.prepare('SELECT 1 FROM transfer_accounts WHERE txid=? AND account_key=?').get(row.txid as string,account));
    if(!included||query.cursor!==`${row!.block_height}:${row!.tx_index}:${row!.txid}`)throw Error('Unknown or stale transfer cursor.');
    after=[row!.block_height as number,row!.tx_index as number,row!.txid as string];
  }
  const args:(string|number)[]=[],where:string[]=[];
  const alias=account?'a':'t';
  let from='transfers AS t INDEXED BY '+(asset?'transfers_asset_position_idx':'transfers_height_idx');
  if(account){
    from='transfer_accounts AS a INDEXED BY '+(asset?'transfer_accounts_scope_position_idx':'transfer_accounts_account_position_idx')+' JOIN transfers AS t ON t.txid=a.txid';
    where.push('a.account_key=?');args.push(account);
  }
  if(asset){where.push(alias+'.asset_id=?');args.push(asset);}
  where.push(`(${alias}.block_height,${alias}.tx_index,${alias}.txid) ${after?'>':'>='} (?,?,?)`);
  args.push(...(after??[0,0,'']),limit+1);
  const rows=db.prepare(`SELECT t.txid,t.block_height,t.tx_index,t.asset_id,t.record_json FROM ${from}
    WHERE ${where.join(' AND ')} ORDER BY ${alias}.block_height,${alias}.tx_index,${alias}.txid LIMIT ?`).all(...args) as unknown as TransferRow[];
  // Unlike the interval endpoints, this legacy page cannot express UNKNOWN in its body.
  const page = rows.slice(0,limit);
  const heights = page.map(row => row.block_height);
  const fromHeight = Math.min(after?.[0] ?? 0, ...heights);
  const through = rows.length > limit ? Math.max(...heights) : Number.MAX_SAFE_INTEGER;
  if (hasProjectionGap(db, fromHeight, through)) throw new ProjectionCoverageUnknownError();
  const items=page.map(row=>{const record=decode(row);return {...record,allocations:record.allocations.map(allocation=>({...allocation,amount:allocation.amount.toString()}))};});
  const last=items.at(-1);
  return {items,nextCursor:rows.length>limit&&last?`${last.blockHeight}:${last.txIndex}:${last.txidDisplayBytes}`:null};
}

/** Deliberately expensive, explicit export only; runtime snapshots stay v2. */
export function completeExportSnapshot(db:DatabaseSync,snapshot:IndexerSnapshot):IndexerSnapshot {
  if(snapshot.schemaVersion===1)return snapshot;
  const records=(db.prepare('SELECT record_json FROM transfers ORDER BY block_height,tx_index,txid').all() as {record_json:string}[]).map(row=>JSON.parse(row.record_json) as StoredTransfer);
  const full=(engine:SerializedEngineSnapshot):SerializedEngineSnapshot=>({...engine,schemaVersion:1,
    transferRecords:engine.canonicalTip?records.filter(row=>row.blockHeight<=engine.canonicalTip!.height):[]});
  return {...snapshot,schemaVersion:1,engineState:full(snapshot.engineState as SerializedEngineSnapshot),
    rollbackEntries:snapshot.rollbackEntries.map(entry=>({...entry,undoToken:full(entry.undoToken as SerializedEngineSnapshot)}))};
}
