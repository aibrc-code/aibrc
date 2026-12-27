import {deliveryActive,deliveryStateHash} from "@aibrc/protocol";
import type {DeliveryBlock} from "./delivery-block.js";
import { createHash } from "node:crypto";
import {
  serializeAgentKeyState,
  MAX_U128,
  type AgentKeyPreState,
  type Grant,
  type GrantGroupRevision,
  type NetworkId,
} from "@aibrc/protocol";
import { protocolStateFromCanonicalObject } from "./state.js";
import type { AgentKeyProvenance, AgentKeySchedule, SerializedEngineSnapshot } from "./types.js";

export const AGENT_KEY_RULES_DIGEST = "576d42355f177f62d2e8eecbe2ebe493fbdeed2e8fe46d8bc5b5487b98c9e52c";
const hex = /^[0-9a-f]{64}$/;
export function validateAgentKeySchedule(s: AgentKeySchedule): void {
  if (
    !Number.isSafeInteger(s.activationHeight) ||
    s.activationHeight < 0 ||
    !hex.test(s.protocolManifestSha256)
  )
    throw Error("AGENT_KEY_RULE_IDENTITY_MISMATCH");
}
export function assertAgentKeyProvenance(
  snapshot: SerializedEngineSnapshot,
  network: NetworkId,
  schedule?: AgentKeySchedule,
): void {
  const stored = snapshot.agentKey;
  const h = snapshot.canonicalTip?.height;
  if (schedule && h !== undefined && h >= schedule.activationHeight) {
    if (
      !stored ||
      stored.network !== network ||
      stored.activationHeight !== schedule.activationHeight ||
      stored.protocolManifestSha256 !== schedule.protocolManifestSha256 ||
      snapshot.lastVerifiedHeight !== h
    )
      throw Error("AGENT_KEY_HISTORY_REPLAY_REQUIRED");
  } else if (stored !== undefined) throw Error("AGENT_KEY_RULE_IDENTITY_MISMATCH");
}

/** Undo for an activated parent must come from that exact verified block. The only
 * parent with no protocol tip is the bootstrap before the first indexed block. */
export function verifyAgentKeyUndo(
  undo: SerializedEngineSnapshot,
  network: NetworkId,
  schedule: AgentKeySchedule | undefined,
  block: { height: number; previousHash: string | null },
  genesis: number | null,
  verifyBytes: boolean,
  deliveryHeight?:number,
  rewind?:DeliveryBlock,
): void {
  const active=deliveryActive(block.height,deliveryHeight);
  if(active!==Array.isArray(undo.deliveryUndo))throw Error("DELIVERY_UNDO_INCOMPATIBLE");
  if(active && verifyBytes){
    if(!rewind)throw Error("DELIVERY_UNDO_PROOF_REQUIRED");
    rewind.replay(undo.deliveryUndo!,true);
    if(deliveryActive(block.height-1,deliveryHeight)){
      if(undo.deliveryScope?.network!==network || undo.deliveryScope.activationHeight!==deliveryHeight ||
          undo.canonicalTip?.height!==block.height-1 || undo.canonicalTip.hash!==block.previousHash ||
          deliveryStateHash(snapshotStateBytes(undo),rewind.ordered())!==undo.stateHash)throw Error("DELIVERY_UNDO_INCOMPATIBLE");
    }else if(undo.deliveryScope || !rewind.ordered().next().done)throw Error("DELIVERY_UNDO_INCOMPATIBLE");
  }else if(!active && undo.deliveryScope)throw Error("DELIVERY_UNDO_INCOMPATIBLE");
  assertAgentKeyProvenance(undo, network, schedule);
  if (!schedule || block.height - 1 < schedule.activationHeight) return;
  if (block.height === genesis && !undo.canonicalTip) return;
  if (
    !undo.agentKey ||
    undo.canonicalTip?.height !== block.height - 1 ||
    undo.canonicalTip.hash !== block.previousHash
  )
    throw Error("INVALID_AGENT_KEY_UNDO_POSITION");
  if (verifyBytes){
    const bytes=snapshotStateBytes(undo);
    decodeAgentKeyState(bytes,undo.deliveryScope?createHash("sha256").update(bytes).digest("hex"):undo.stateHash,
      undo.agentKey,undo.canonicalTip.height);
  }
}

function tuples(value: unknown, width: number): unknown[][] {
  if (!Array.isArray(value) || value.some((row) => !Array.isArray(row) || row.length !== width))
    throw Error("INVALID_AGENT_KEY_CANONICAL_ROWS");
  return value;
}
function digest(value: unknown): string {
  if (typeof value !== "string" || !hex.test(value)) throw Error("INVALID_AGENT_KEY_HEX");
  return value;
}
function amount(value: unknown): bigint {
  if (
    typeof value !== "string" ||
    !/^[1-9][0-9]*$/.test(value) ||
    value.length > 39 ||
    BigInt(value) > MAX_U128
  )
    throw Error("INVALID_AGENT_KEY_AMOUNT");
  return BigInt(value);
}
function height(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 0xffffffff)
    throw Error("INVALID_AGENT_KEY_HEIGHT");
  return value;
}

/** Source authentication is the caller's responsibility. Reject a mismatched digest before parsing, then demand byte-exact roundtrip. */
export interface DecodedAgentKeyState extends AgentKeyPreState {
  readonly grantsById: ReadonlyMap<string, Grant>;
  readonly groupsByKey: ReadonlyMap<string, GrantGroupRevision>;
  readonly epochsByOwner: ReadonlyMap<string, string>;
}

export function decodeAgentKeyState(
  bytes: Buffer,
  stateHash: string,
  identity: AgentKeyProvenance,
  tipHeight: number,
): DecodedAgentKeyState {
  validateAgentKeySchedule(identity);
  if (!hex.test(stateHash) || createHash("sha256").update(bytes).digest("hex") !== stateHash)
    throw Error("PERSISTED_STATE_HASH_MISMATCH");
  const doc = JSON.parse(bytes.toString("utf8"));
  const protocol = protocolStateFromCanonicalObject(doc);
  for (const [assetId, asset] of protocol.assetsById) {
    digest(assetId);
    digest(asset.deployTxid);
    amount(asset.totalSupply.toString());
    if (
      asset.network !== identity.network ||
      !Number.isInteger(asset.ownerOutputIndex) ||
      asset.ownerOutputIndex < 0 ||
      asset.ownerOutputIndex > 65535 ||
      !Number.isSafeInteger(asset.locator.blockHeight) ||
      asset.locator.blockHeight < 0 ||
      asset.locator.blockHeight > tipHeight ||
      !Number.isInteger(asset.locator.txIndex) ||
      asset.locator.txIndex < 0 ||
      asset.locator.txIndex > 65535 ||
      protocol.assetIdByName.get(asset.name) !== assetId ||
      protocol.assetIdByLocator.get(asset.locator.blockHeight + ":" + asset.locator.txIndex) !== assetId
    )
      throw Error("INVALID_AGENT_KEY_BASE_ASSET");
  }
  if (
    protocol.assetsById.size !== protocol.assetIdByName.size ||
    protocol.assetsById.size !== protocol.assetIdByLocator.size
  )
    throw Error("INVALID_AGENT_KEY_BASE_INDEX");
  for (const [key, n] of protocol.balances) {
    if (!/^[0-9a-f]{64}:[0-9a-f]{64}$/.test(key) || !protocol.assetsById.has(key.slice(0, 64)))
      throw Error("INVALID_AGENT_KEY_BASE_BALANCE");
    amount(n.toString());
  }
  const grants: Grant[] = tuples(doc.grants ?? [], 9).map(
    ([id, owner, agent, asset, cap, left, h, end, E]) => {
      if (height(h) > tipHeight) throw Error("GRANT_AHEAD_OF_SNAPSHOT");
      return {
        id: digest(id),
        owner: digest(owner),
        agent: digest(agent),
        asset: digest(asset),
        cap: amount(cap),
        remaining: amount(left),
        height: height(h),
        expiry: height(end),
        grantE: digest(E),
      };
    },
  );
  const grantGroups: GrantGroupRevision[] = tuples(doc.grantGroups ?? [], 4).map(([o, a, x, g]) => ({
    owner: digest(o),
    agent: digest(a),
    asset: digest(x),
    revision: digest(g),
  }));
  const ownerEpochs = tuples(doc.ownerEpochs ?? [], 2).map(([o, E]) => [digest(o), digest(E)] as const);
  const preState: AgentKeyPreState = { protocol, grants, grantGroups, ownerEpochs };
  const groupKeys = new Map(grantGroups.map((g) => [g.owner + g.agent + g.asset, g]));
  const epochsByOwner = new Map(ownerEpochs),
    grantsById = new Map(grants.map((g) => [g.id, g]));
  const occupied = new Set<string>();
  if (
    groupKeys.size !== grantGroups.length ||
    epochsByOwner.size !== ownerEpochs.length ||
    grantsById.size !== grants.length ||
    grantGroups.some((g) => !protocol.assetsById.has(g.asset) || g.owner === g.agent)
  )
    throw Error("INVALID_AGENT_KEY_GROUPS");
  for (const g of grants) {
    const group = g.owner + g.agent + g.asset;
    if (
      !groupKeys.has(group) ||
      occupied.has(group) ||
      g.remaining > g.cap ||
      g.height < identity.activationHeight ||
      g.expiry < g.height + 1
    )
      throw Error("INVALID_AGENT_KEY_GRANT");
    occupied.add(group);
  }
  if (!serializeAgentKeyState(protocol, grants, grantGroups, ownerEpochs).equals(bytes))
    throw Error("NON_CANONICAL_AGENT_KEY_STATE");
  return { ...preState, grantsById, groupsByKey: groupKeys, epochsByOwner };
}

export function snapshotStateBytes(snapshot: SerializedEngineSnapshot): Buffer {
  const text = snapshot.protocolStateHex;
  if (typeof text !== "string" || text.length % 2 || /[^0-9a-f]/.test(text))
    throw Error("INVALID_ENGINE_CANONICAL_HEX");
  return Buffer.from(text, "hex");
}
