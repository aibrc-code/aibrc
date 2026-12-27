import type { DatabaseSync, StatementSync, SQLInputValue } from "node:sqlite";
import type { IndexerSnapshot, RollbackJournalEntry } from "../core/types.js";
import type {
  OfflineTransactionMetadata,
  SerializedEngineSnapshot,
} from "../engine/types.js";
import {
  decodeDeployStructure,
  deriveAccountKey,
  encodeAssetLocator,
  extractAibrcPayloadsFromOutputs,
  INPUT_AUTHORIZATION_RULE_ID,
  type AssetRecord,
  type ProtocolState,
} from "@aibrc/protocol";

type Asset = SerializedEngineSnapshot["indexedAssets"][number];

function matchesDeployment(row: Asset, assetId: string, asset: AssetRecord): boolean {
  return (
    row.assetId === assetId &&
    row.deployTxidDisplayBytes === asset.deployTxid &&
    row.deployHeight === asset.locator.blockHeight &&
    row.deployTxIndex === asset.locator.txIndex &&
    row.locator?.blockHeight === asset.locator.blockHeight &&
    row.locator.txIndex === asset.locator.txIndex &&
    row.name === asset.name &&
    row.totalSupply === asset.totalSupply.toString() &&
    row.compactLocatorHex === encodeAssetLocator(asset.locator).toString("hex") &&
    /^[0-9a-f]{64}$/.test(row.ownerAccount) &&
    /^[0-9a-f]{64}$/.test(row.deployerAccount)
  );
}

/** Only runs on duplicate ancillary records. Original inputs/outputs supply the two
 * account identities that cannot be recovered from today's token balance. */
function fromRetainedDeployment(
  assetId: string,
  asset: AssetRecord,
  engine: SerializedEngineSnapshot,
  entries: readonly RollbackJournalEntry[],
): Asset | undefined {
  const index = entries.findIndex((e) => e.block.height === asset.locator.blockHeight);
  if (index < 0) return;
  const block = entries[index]!.block;
  const after = (entries[index + 1]?.undoToken ?? engine) as SerializedEngineSnapshot;
  const tx = block.transactions.find((t) => t.txid === asset.deployTxid);
  const context = tx?.metadata as OfflineTransactionMetadata | undefined;
  const applied = after.lastBlockOutcomes.find((o) => o.txIndex === asset.locator.txIndex);
  if (
    after.canonicalTip?.hash !== block.hash ||
    after.canonicalTip.height !== block.height ||
    context?.txidDisplayBytes !== asset.deployTxid ||
    context.txIndex !== asset.locator.txIndex ||
    context.inputAuthorizationRuleId !== INPUT_AUTHORIZATION_RULE_ID ||
    context.payloadSource?.kind !== "CANONICAL_OUTPUT_EXTRACTION" ||
    applied?.txidDisplayBytes !== asset.deployTxid ||
    applied.result.status !== "APPLIED" ||
    applied.result.assetId !== assetId
  )
    return;
  try {
    const { inputs, outputs } = context.bitcoinTransactionContext;
    const extracted = extractAibrcPayloadsFromOutputs(outputs);
    if (extracted.recognizedMarkerCount !== 1 || !extracted.payloads[0]) return;
    const deploy = decodeDeployStructure(extracted.payloads[0]);
    if (
      deploy.canonicalNameBytes.toString("utf8") !== asset.name ||
      deploy.totalSupply !== asset.totalSupply ||
      deploy.ownerOutputIndex !== asset.ownerOutputIndex
    )
      return;
    const sender = inputs[deploy.deployAuthInputIndex],
      owner = outputs[deploy.ownerOutputIndex];
    if (!sender || !owner) return;
    return {
      assetId,
      name: asset.name,
      totalSupply: asset.totalSupply.toString(),
      locator: asset.locator,
      compactLocatorHex: encodeAssetLocator(asset.locator).toString("hex"),
      deployTxidDisplayBytes: asset.deployTxid,
      deployHeight: block.height,
      deployTxIndex: asset.locator.txIndex,
      deployerAccount: deriveAccountKey(sender.prevoutScriptPubKeyHex),
      ownerAccount: deriveAccountKey(owner.scriptPubKeyHex),
    };
  } catch {
    return;
  } // Missing or contradictory local material supplies no asset identity.
}

export function indexedAssetProjection(
  engine: SerializedEngineSnapshot,
  state: ProtocolState,
  inputVersion: IndexerSnapshot["schemaVersion"],
  entries: readonly RollbackJournalEntry[],
  flag: (txid: string | null, reason: string) => void,
) {
  const ids = new Set<string>(),
    duplicates = new Set<string>(),
    badNames = new Set<string>();
  for (const row of engine.indexedAssets) {
    if (ids.has(row.assetId)) duplicates.add(row.assetId);
    if (inputVersion === 2 && state.assetsById.get(row.assetId)?.name !== row.name) {
      duplicates.add(row.assetId);
      badNames.add(row.assetId);
    }
    ids.add(row.assetId);
  }
  if (!duplicates.size) return { assets: engine.indexedAssets, ids };
  // An explicit full legacy archive is a supplied source, with its own frozen
  // history contract. Never silently choose between two entries at import.
  if (inputVersion === 1) return { assets: engine.indexedAssets, ids, invalidLegacySource: true };

  const tip = entries.at(-1);
  const prior = tip?.undoToken as SerializedEngineSnapshot | undefined;
  const priorById = new Map<string, Asset | null>();
  if (
    prior?.canonicalTip &&
    prior.canonicalTip.height === tip!.block.height - 1 &&
    prior.canonicalTip.hash === tip!.block.previousHash &&
    prior.inputAuthorizationRuleId === INPUT_AUTHORIZATION_RULE_ID
  ) {
    for (const row of prior.indexedAssets)
      if (duplicates.has(row.assetId)) priorById.set(row.assetId, priorById.has(row.assetId) ? null : row);
  }
  const assets = engine.indexedAssets.filter((row) => !duplicates.has(row.assetId));
  for (const id of duplicates) {
    const asset = state.assetsById.get(id);
    flag(
      asset?.deployTxid ?? null,
      badNames.has(id) ? "SQLITE_QUERY_ASSET_NAME_MISMATCH" : "DUPLICATE_INDEXED_ASSET_ID",
    );
    const previous = priorById.get(id);
    const trusted =
      asset &&
      (previous && matchesDeployment(previous, id, asset)
        ? previous
        : fromRetainedDeployment(id, asset, engine, entries));
    if (trusted) assets.push(trusted);
    else ids.delete(id); // No trustworthy display/ownership record; the existing maturity reader yields UNKNOWN.
  }
  assets.sort((a, b) => (a.assetId < b.assetId ? -1 : a.assetId > b.assetId ? 1 : 0));
  return { assets, ids };
}

const uniqueKeys = {
  assets: ["asset_id", "name"],
  canonical_names: ["name", "asset_id"],
  locators: ["locator_key", "asset_id"],
} as const;

/** Keep the normal indexed upsert. Only inspect the occupying row if SQLite
 * reports this table's specific secondary UNIQUE constraint. Delete it only
 * when the verified canonical mapping positively contradicts that assignment.
 * The regular pass writes each still-desired primary key with its correct value. */
export function projectedUpsert(
  db: DatabaseSync,
  statement: StatementSync,
  table: keyof typeof uniqueKeys,
  expected: (key: string) => string | undefined,
  notify: (key: string) => void,
) {
  const [primary, secondary] = uniqueKeys[table];
  return (key: string, value: string, ...rest: SQLInputValue[]): number => {
    try {
      return Number(statement.run(key, value, ...rest).changes);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        (error as { errcode?: number }).errcode !== 2067 ||
        error.message !== "UNIQUE constraint failed: " + table + "." + secondary ||
        expected(key) !== value
      )
        throw error;
      const row = db.prepare(`SELECT ${primary} holder FROM ${table} WHERE ${secondary}=?`).get(value);
      if (typeof row?.holder !== "string" || row.holder === key || expected(row.holder) === value)
        throw error;
      const removed = db
        .prepare(`DELETE FROM ${table} WHERE ${primary}=? AND ${secondary}=?`)
        .run(row.holder, value);
      if (!removed.changes) throw error;
      notify(key);
      return Number(removed.changes) + Number(statement.run(key, value, ...rest).changes);
    }
  };
}
