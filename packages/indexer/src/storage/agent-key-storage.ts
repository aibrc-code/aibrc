import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  AgentKeyEffect,
  AgentKeyResult,
  Grant,
  GrantGroupRevision,
} from "@aibrc/protocol";
import type { AgentKeyProvenance, SerializedEngineSnapshot } from "../engine/types.js";
import type { DecodedAgentKeyState } from "../engine/agent-key-snapshot.js";

export interface AgentKeyReceipt {
  height: number;
  blockHash: string;
  txIndex: number;
  txid: string;
  result: AgentKeyResult;
  effect: AgentKeyEffect;
  paymentTerms?: import("@aibrc/protocol").PaymentTerms;
}

const AGENT_KEY_TABLE_SQL = `
 CREATE TABLE IF NOT EXISTS agent_key_grants(id TEXT PRIMARY KEY, owner TEXT NOT NULL, agent TEXT NOT NULL, asset TEXT NOT NULL,
   cap TEXT NOT NULL, remaining TEXT NOT NULL, height INTEGER NOT NULL, expiry INTEGER NOT NULL, epoch TEXT NOT NULL, UNIQUE(owner,agent,asset)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS agent_key_groups(owner TEXT NOT NULL, agent TEXT NOT NULL, asset TEXT NOT NULL, revision TEXT NOT NULL,
   PRIMARY KEY(owner,agent,asset)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS agent_key_epochs(owner TEXT PRIMARY KEY, epoch TEXT NOT NULL) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS agent_key_results(height INTEGER NOT NULL, tx_index INTEGER NOT NULL, block_hash TEXT NOT NULL,
   txid TEXT NOT NULL UNIQUE, grant_id TEXT, replaced_id TEXT, terminal_id TEXT, record_json TEXT NOT NULL, evidence_hash TEXT NOT NULL,
   PRIMARY KEY(height,tx_index)) WITHOUT ROWID;
`;
export const AGENT_KEY_INDEX_SQL = `
 CREATE INDEX IF NOT EXISTS agent_key_balance_idx ON balances(account_key,asset_id);
 CREATE INDEX IF NOT EXISTS agent_key_owner_idx ON agent_key_grants(owner,id);
 CREATE INDEX IF NOT EXISTS agent_key_agent_idx ON agent_key_grants(agent,id);
 CREATE INDEX IF NOT EXISTS agent_key_grant_history_idx ON agent_key_results(grant_id,height,tx_index);
 CREATE INDEX IF NOT EXISTS agent_key_payer_idx ON agent_key_results(
   json_extract(record_json,'$.result.signingAccount'),height DESC,tx_index DESC)
   WHERE json_extract(record_json,'$.result.operation')='transfer_for' AND json_extract(record_json,'$.result.status')='APPLIED';
 CREATE INDEX IF NOT EXISTS agent_key_funder_idx ON agent_key_results(
   json_extract(record_json,'$.result.debitedAccount'),height DESC,tx_index DESC)
   WHERE json_extract(record_json,'$.result.operation')='transfer_for' AND json_extract(record_json,'$.result.status')='APPLIED';
 CREATE INDEX IF NOT EXISTS agent_key_terminal_idx ON agent_key_results(terminal_id,height,tx_index);
`;

export const AGENT_KEY_SQL = AGENT_KEY_TABLE_SQL + AGENT_KEY_INDEX_SQL;

const key = (o: string, a: string, x: string) => o + a + x;
const makeKeys = () => ({
  grants: new Set<string>(),
  groups: new Map<string, [string, string, string]>(),
  epochs: new Set<string>(),
});
type Keys = ReturnType<typeof makeKeys>;
function touched(k: Keys, r: AgentKeyReceipt): void {
  const v = r.result,
    f = r.effect;
  if (v.status !== "APPLIED") return;
  if (v.operation === "revoke_all") {
    k.epochs.add(v.debitedAccount!);
    return;
  }
  k.grants.add(v.grantId!);
  if (f.replacedGrantId) k.grants.add(f.replacedGrantId);
  if (v.operation === "delegate" || (v.operation === "revoke" && !v.cleanup)) {
    const g: [string, string, string] = [v.debitedAccount!, f.agent!, v.assetId!];
    k.groups.set(key(...g), g);
  }
}
export function receiptTerminal(r: AgentKeyReceipt): string | null {
  if (r.effect.replacedGrantId) return r.effect.replacedGrantId;
  return ["REVOKED", "CLEANED", "EXHAUSTED"].includes(r.effect.disposition) ? r.result.grantId : null;
}
export function receiptDigest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
export function readReceipt(row: Record<string, unknown>): AgentKeyReceipt {
  const text = row.record_json;
  if (typeof text !== "string" || receiptDigest(text) !== row.evidence_hash)
    throw Error("AGENT_KEY_RECEIPT_EVIDENCE_MISMATCH");
  const r = JSON.parse(text) as AgentKeyReceipt;
  if (
    r.height !== row.height ||
    r.txIndex !== row.tx_index ||
    r.blockHash !== row.block_hash ||
    r.txid !== row.txid ||
    r.result.grantId !== row.grant_id ||
    r.effect.replacedGrantId !== row.replaced_id ||
    receiptTerminal(r) !== row.terminal_id
  )
    throw Error("AGENT_KEY_RECEIPT_POSITION_MISMATCH");
  return r;
}
function writeReceipts(db: DatabaseSync, receipts: readonly AgentKeyReceipt[]): void {
  if (!receipts.length) return;
  const insert = db.prepare(
    "INSERT INTO agent_key_results(height,tx_index,block_hash,txid,grant_id,replaced_id,terminal_id,record_json,evidence_hash) VALUES(?,?,?,?,?,?,?,?,?)",
  );
  for (const r of receipts) {
    const text = JSON.stringify(r);
    insert.run(
      r.height,
      r.txIndex,
      r.blockHash,
      r.txid,
      r.result.grantId,
      r.effect.replacedGrantId,
      receiptTerminal(r),
      text,
      receiptDigest(text),
    );
  }
}
function blockReceipts(engine: SerializedEngineSnapshot): AgentKeyReceipt[] {
  const tip = engine.canonicalTip;
  if (!tip) return [];
  return engine.lastBlockOutcomes.flatMap((o) => {
    if (!("operation" in o.result)) return [];
    if (!o.agentKeyEffect) throw Error("AGENT_KEY_TRANSACTION_EFFECT_REQUIRED");
    return [
      {
        height: tip.height,
        blockHash: tip.hash,
        txIndex: o.txIndex,
        txid: o.txidDisplayBytes,
        result: o.result,
        effect: o.agentKeyEffect,
        ...(o.paymentTerms ? {paymentTerms:o.paymentTerms} : {}),
      },
    ];
  });
}
export interface AgentKeyHistoryExport {
  readonly identity: AgentKeyProvenance;
  readonly rows: readonly AgentKeyReceipt[];
  readonly sha256: string;
}

export function exportAgentKeyHistory(db: DatabaseSync, identity: AgentKeyProvenance): AgentKeyHistoryExport {
  const rows = db.prepare("SELECT * FROM agent_key_results ORDER BY height,tx_index").all().map(readReceipt);
  return { identity, rows, sha256: receiptDigest(JSON.stringify(rows)) };
}

function writeState(
  db: DatabaseSync,
  keys: Keys,
  grants: ReadonlyMap<string, Grant>,
  groups: ReadonlyMap<string, GrantGroupRevision>,
  epochs: ReadonlyMap<string, string>,
) {
  const dropGrant = db.prepare("DELETE FROM agent_key_grants WHERE id=?");
  const putGrant =
    db.prepare(`INSERT INTO agent_key_grants(id,owner,agent,asset,cap,remaining,height,expiry,epoch) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,agent=excluded.agent,asset=excluded.asset,cap=excluded.cap,
    remaining=excluded.remaining,height=excluded.height,expiry=excluded.expiry,epoch=excluded.epoch`);
  // Remove replaced IDs before restoring/inserting a different ID with the same group.
  for (const id of keys.grants) if (!grants.has(id)) dropGrant.run(id);
  for (const id of keys.grants) {
    const g = grants.get(id);
    if (g)
      putGrant.run(
        id,
        g.owner,
        g.agent,
        g.asset,
        g.cap.toString(),
        g.remaining.toString(),
        g.height,
        g.expiry,
        g.grantE,
      );
  }
  const putGroup = db.prepare(
    "INSERT INTO agent_key_groups(owner,agent,asset,revision) VALUES(?,?,?,?) ON CONFLICT(owner,agent,asset) DO UPDATE SET revision=excluded.revision",
  );
  const dropGroup = db.prepare("DELETE FROM agent_key_groups WHERE owner=? AND agent=? AND asset=?");
  for (const [k, tuple] of keys.groups) {
    const g = groups.get(k);
    if (g) putGroup.run(...tuple, g.revision);
    else dropGroup.run(...tuple);
  }
  const putEpoch = db.prepare(
    "INSERT INTO agent_key_epochs(owner,epoch) VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET epoch=excluded.epoch",
  );
  const dropEpoch = db.prepare("DELETE FROM agent_key_epochs WHERE owner=?");
  for (const owner of keys.epochs) {
    const E = epochs.get(owner);
    if (E !== undefined) putEpoch.run(owner, E);
    else dropEpoch.run(owner);
  }
}

/** Runs inside the existing canonical snapshot transaction, before its history is pruned. */
export function syncAgentKeyStorage(
  db: DatabaseSync,
  engine: SerializedEngineSnapshot,
  state: DecodedAgentKeyState | undefined,
  cursorHeight: number,
  priorHeight: number | null,
  forward: boolean,
  history?: AgentKeyHistoryExport,
  retained: readonly SerializedEngineSnapshot[] = [],
): void {
  const keys = makeKeys();
  if (priorHeight !== null && priorHeight > cursorHeight) {
    for (const row of db
      .prepare("SELECT * FROM agent_key_results WHERE height>? ORDER BY height DESC,tx_index DESC")
      .iterate(cursorHeight))
      touched(keys, readReceipt(row));
    db.prepare("DELETE FROM agent_key_results WHERE height>?").run(cursorHeight);
  }
  const rows = forward ? blockReceipts(engine) : [];
  for (const r of rows) touched(keys, r);
  if (history) {
    if (
      !engine.agentKey ||
      history.identity.network !== engine.agentKey.network ||
      history.identity.activationHeight !== engine.agentKey.activationHeight ||
      history.identity.protocolManifestSha256 !== engine.agentKey.protocolManifestSha256 ||
      receiptDigest(JSON.stringify(history.rows)) !== history.sha256 ||
      history.rows.some((r) => r.height > cursorHeight || r.height < engine.agentKey!.activationHeight)
    )
      throw Error("AGENT_KEY_ARCHIVE_IDENTITY_MISMATCH");
    const verifiedRows = new Map(
      [engine, ...retained].flatMap(blockReceipts).map((r) => [r.height + ":" + r.txIndex, r]),
    );
    const knownBlocks = new Map(
      [engine, ...retained].flatMap((s) =>
        s.canonicalTip ? [[s.canonicalTip.height, s.canonicalTip.hash] as const] : [],
      ),
    );
    let lastHeight = -1,
      lastIndex = -1;
    for (const r of history.rows) {
      if (
        !Number.isSafeInteger(r.height) ||
        !Number.isSafeInteger(r.txIndex) ||
        r.txIndex < 0 ||
        r.height < lastHeight ||
        (r.height === lastHeight && r.txIndex <= lastIndex) ||
        !/^([a-f0-9]{64})$/.test(r.txid) ||
        !/^([a-f0-9]{64})$/.test(r.blockHash)
      )
        throw Error("AGENT_KEY_ARCHIVE_POSITION_MISMATCH");
      if (knownBlocks.has(r.height)) {
        const key = r.height + ":" + r.txIndex;
        if (knownBlocks.get(r.height) !== r.blockHash || !isDeepStrictEqual(verifiedRows.get(key), r))
          throw Error("AGENT_KEY_ARCHIVE_RECEIPT_MISMATCH");
        verifiedRows.delete(key);
      }
      lastHeight = r.height;
      lastIndex = r.txIndex;
    }
    if (verifiedRows.size) throw Error("AGENT_KEY_ARCHIVE_RECEIPT_MISSING");
    writeReceipts(db, history.rows);
  } else writeReceipts(db, rows);
  if (priorHeight === null && state) {
    // Fresh trusted restore (including a verified pre-state before the first local block).
    for (const g of state.grants) keys.grants.add(g.id);
    for (const g of state.grantGroups)
      keys.groups.set(key(g.owner, g.agent, g.asset), [g.owner, g.agent, g.asset]);
    for (const [o] of state.ownerEpochs) keys.epochs.add(o);
  }
  if (!keys.grants.size && !keys.groups.size && !keys.epochs.size) return;
  writeState(
    db,
    keys,
    state?.grantsById ?? new Map(),
    state?.groupsByKey ?? new Map(),
    state?.epochsByOwner ?? new Map(),
  );
}
