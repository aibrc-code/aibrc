import { Buffer } from "buffer";
import { sha256Bytes } from "./hash.js";
import {
  createProtocolState, type AssetRecord, type ProtocolState,
} from "./index.js";
import { canonicalStateFields } from "./state-fields.js";
import { balanceKey } from "./transfer-state.js";
import { deriveGrantContext } from "./agent-key-wire.js";
import { MAX_U128, type NetworkId } from "./wire.js";

export const INITIAL_GRANT_MARKER = "00".repeat(32);

export interface Grant {
  readonly id: string;
  readonly owner: string;
  readonly agent: string;
  readonly asset: string;
  readonly cap: bigint;
  readonly remaining: bigint;
  readonly height: number;
  readonly expiry: number;
  readonly grantE: string;
}

interface Group extends GrantGroupRevision {
  /** Derived pointer. Only the four consensus fields above enter the fingerprint. */
  readonly grantId: string | null;
}

type Undo = () => void;
type Recording = { writes?: Undo[] };

/** Block-local undo for the actual V1 and V2 map writes. Values are replaced, never edited in place. */
class ReversibleMap<K, V> extends Map<K, V> {
  constructor(private readonly recording: Recording, initial?: ReadonlyMap<K, V>) {
    super();
    if (initial) for (const [k, v] of initial) super.set(k, v);
  }

  private record(key: K): void {
    const writes = this.recording.writes;
    if (!writes) return;
    if (this.has(key)) {
      const before = this.get(key)!;
      writes.push(() => { super.set(key, before); });
    } else {
      writes.push(() => { super.delete(key); });
    }
  }

  override set(key: K, value: V): this {
    this.record(key);
    return super.set(key, value);
  }

  override delete(key: K): boolean {
    if (!this.has(key)) return false;
    this.record(key);
    return super.delete(key);
  }
}

function rewind(writes: Undo[]): void {
  for (let i = writes.length - 1; i >= 0; i--) writes[i]!();
  writes.length = 0;
}

function groupKey(owner: string, agent: string, asset: string): string {
  return owner + agent + asset;
}

export interface GrantGroupRevision {
  readonly owner: string;
  readonly agent: string;
  readonly asset: string;
  readonly revision: string;
}

/** A logical pre-state from a previously verified block, never a user-supplied wire instruction. */
export interface AgentKeyPreState {
  readonly protocol: ProtocolState;
  readonly grants: readonly Grant[];
  readonly grantGroups: readonly GrantGroupRevision[];
  readonly ownerEpochs: readonly (readonly [string, string])[];
}

function canonicalId(value: string): boolean {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function compare(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }

/** Format a canonical in-memory view; this writer does not import or authorize it. */
export function serializeAgentKeyState(
  base: ProtocolState, grants: Iterable<Grant>, groups: Iterable<GrantGroupRevision>,
  epochs: Iterable<readonly [string, string]>,
): Buffer {
  const grantRows = [...grants].sort((a, b) => compare(a.id, b.id)).map(g => [
    g.id, g.owner, g.agent, g.asset, g.cap.toString(), g.remaining.toString(), g.height, g.expiry, g.grantE,
  ]);
  const groupRows = [...groups].sort((a, b) =>
    compare(a.owner, b.owner) || compare(a.agent, b.agent) || compare(a.asset, b.asset)
  ).map(g => [g.owner, g.agent, g.asset, g.revision]);
  const ownerRows = [...epochs].sort(([a], [b]) => compare(a, b));
  return Buffer.from(JSON.stringify({
    ...canonicalStateFields(base),
    grants: grantRows.length ? grantRows : undefined,
    grantGroups: groupRows.length ? groupRows : undefined,
    ownerEpochs: ownerRows.length ? ownerRows : undefined,
  }), "utf8");
}

/** Internal working state. Only the block executor publishes changes. */
export class GrantState {
  private readonly recording: Recording = {};
  private revision = {};
  readonly protocol: ProtocolState;
  readonly grants = new ReversibleMap<string, Grant>(this.recording);
  readonly epochs = new ReversibleMap<string, string>(this.recording);
  private readonly groups = new ReversibleMap<string, Group>(this.recording);
  // Non-consensus lookup for the authority in force at a CREATE's exact
  // transaction position. Replacements and reorgs update it with the same undo.
  private readonly byOwnerAsset = new ReversibleMap<string,ReversibleMap<string,true>>(this.recording);
  private indexGrant(g:Grant){
    const key=balanceKey(g.asset,g.owner);
    let ids=this.byOwnerAsset.get(key);
    if(!ids){ids=new ReversibleMap(this.recording);this.byOwnerAsset.set(key,ids);}
    ids.set(g.id,true);
  }
  private unindexGrant(g:Grant){
    const key=balanceKey(g.asset,g.owner),ids=this.byOwnerAsset.get(key);
    if(!ids?.delete(g.id))throw Error("AGENT_KEY_GRANT_INDEX_MISMATCH");
    if(!ids.size)this.byOwnerAsset.delete(key);
  }
  hasActiveGrant(owner:string,asset:string,height:number):boolean{
    const ids=this.byOwnerAsset.get(balanceKey(asset,owner));
    if(!ids)return false;
    const epoch=this.epoch(owner);
    for(const id of ids.keys()){
      const g=this.grants.get(id);
      if(!g||g.owner!==owner||g.asset!==asset)throw Error("AGENT_KEY_GRANT_INDEX_MISMATCH");
      if(g.grantE===epoch && g.height<height && height<=g.expiry && g.remaining>0n)return true;
    }
    return false;
  }

  constructor(readonly network: NetworkId, preState: ProtocolState | AgentKeyPreState = createProtocolState()) {
    const initial = "protocol" in preState ? preState.protocol : preState;
    const assets = new Map<string, AssetRecord>();
    for (const [id, asset] of initial.assetsById) assets.set(id, { ...asset, locator: { ...asset.locator } });
    this.protocol = {
      assetsById: new ReversibleMap(this.recording, assets),
      assetIdByName: new ReversibleMap(this.recording, initial.assetIdByName),
      assetIdByLocator: new ReversibleMap(this.recording, initial.assetIdByLocator),
      balances: new ReversibleMap(this.recording, initial.balances),
    };
    if ("protocol" in preState) this.loadPreState(preState);
  }

  private loadPreState(pre: AgentKeyPreState): void {
    for (const [owner, epoch] of pre.ownerEpochs) {
      if (!canonicalId(owner) || !canonicalId(epoch) || this.epochs.has(owner)) throw new Error("INVALID_OWNER_EPOCH_ROW");
      this.epochs.set(owner, epoch);
    }
    for (const row of pre.grantGroups) {
      const key = groupKey(row.owner, row.agent, row.asset);
      if (![row.owner, row.agent, row.asset, row.revision].every(canonicalId) || this.groups.has(key) ||
        this.protocol.assetsById.get(row.asset)?.network !== this.network) throw new Error("INVALID_GRANT_GROUP_ROW");
      this.groups.set(key, { ...row, grantId: null });
    }
    for (const g of pre.grants) {
      const group = this.group(g.owner, g.agent, g.asset);
      if (!group || group.grantId !== null || ![g.id, g.owner, g.agent, g.asset, g.grantE].every(canonicalId) ||
        this.grants.has(g.id) || g.owner === g.agent || typeof g.remaining !== "bigint" || typeof g.cap !== "bigint" ||
        g.remaining <= 0n || g.remaining > g.cap || g.cap > MAX_U128 ||
        !Number.isInteger(g.height) || g.height < 0 || !Number.isInteger(g.expiry) ||
        g.expiry > 0xffffffff || g.expiry < g.height + 1) throw new Error("INVALID_GRANT_ROW");
      this.grants.set(g.id, { ...g });this.indexGrant(g);
      this.groups.set(groupKey(g.owner, g.agent, g.asset), { ...group, grantId: g.id });
    }
  }

  applyBlock<T>(apply: () => T): { value: T; rollback: Undo } {
    const previous = this.revision;
    const current = {};
    const writes: Undo[] = [];
    if (this.recording.writes) throw new Error("BLOCK_ALREADY_IN_PROGRESS");
    this.recording.writes = writes;
    try {
      const value = apply();
      this.revision = current;
      return {
        value, rollback: () => {
          if (this.recording.writes || this.revision !== current) throw new Error("ROLLBACK_REQUIRES_CURRENT_BLOCK");
          rewind(writes);
          this.revision = previous;
        }
      };
    } catch (error) {
      rewind(writes);
      throw error;
    } finally {
      delete this.recording.writes;
    }
  }

  balance(asset: string, account: string): bigint {
    return this.protocol.balances.get(balanceKey(asset, account)) ?? 0n;
  }

  epoch(owner: string): string {
    return this.epochs.get(owner) ?? INITIAL_GRANT_MARKER;
  }

  group(owner: string, agent: string, asset: string): Group | undefined {
    return this.groups.get(groupKey(owner, agent, asset));
  }

  context(owner: string, agent: string, asset: string): string {
    const epoch = this.epoch(owner);
    const group = this.group(owner, agent, asset);
    const grant = group?.grantId ? this.grants.get(group.grantId) : undefined;
    const remaining = grant?.grantE === epoch ? grant.remaining : 0n;
    return deriveGrantContext(this.network, owner, agent, asset, epoch, group?.revision ?? INITIAL_GRANT_MARKER, remaining);
  }

  replace(grant: Grant, revision: string): void {
    const { owner, agent, asset, id } = grant;
    const key = groupKey(owner, agent, asset);
    const old = this.groups.get(key);
    if (old?.grantId) {
      this.unindexGrant(this.grants.get(old.grantId)!);
      this.grants.delete(old.grantId);
    }
    this.grants.set(id, grant);this.indexGrant(grant);
    this.groups.set(key, { owner, agent, asset, revision, grantId: id });
  }

  remove(grant: Grant, revision?: string): void {
    const key = groupKey(grant.owner, grant.agent, grant.asset);
    const group = this.groups.get(key)!;
    this.unindexGrant(grant);
    this.grants.delete(grant.id);
    if (group.grantId === grant.id) {
      this.groups.set(key, { ...group, revision: revision ?? group.revision, grantId: null });
    }
  }

  bytes(): Buffer {
    return serializeAgentKeyState(this.protocol, this.grants.values(), this.groups.values(), this.epochs);
  }

  hash(): string {
    return sha256Bytes(this.bytes()).toString("hex");
  }
}
