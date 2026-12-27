import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  MAX_PERSISTENT_QUERY_ITEMS,
  MAX_PERSISTENT_QUERY_CURSOR_LENGTH,
  type LocalAgentKeyQuery,
  type AgentKeyView,
  type GrantView,
  type AgentKeyPosition,
  type AgentKeyTransactionView,
  type GrantListRequest,
  type GrantHistoryRequest,
  type BlockOutcomeContract,
} from "../query/index.js";
import { readReceipt, type AgentKeyReceipt } from "./agent-key-storage.js";

const id = (s: string) => {
  if (typeof s !== "string" || !/^[0-9a-f]{64}$/.test(s)) throw Error("INVALID_AGENT_KEY_QUERY_ID");
  return s;
};
const pos = (r: AgentKeyReceipt): AgentKeyPosition => ({
  height: r.height,
  blockHash: r.blockHash,
  txIndex: r.txIndex,
  txid: r.txid,
});
function unknown(): AgentKeyTransactionView {
  return {
    position: null,
    status: "UNKNOWN",
    result: null,
    verifiedAssetId: null,
    effect: null,
    remainingBefore: null,
    remainingAfter: null,
    actualSpent: null,
    failureReason: null,
  };
}
function confirmed(r: AgentKeyReceipt): AgentKeyTransactionView {
  const verifiedAssetId =
    r.result.status === "APPLIED" || (r.result.grantId !== null && r.result.debitedAccount !== null)
      ? r.result.assetId
      : null;
  return {
    position: pos(r),
    status: r.result.status,
    result: r.result,
    verifiedAssetId,
    effect: r.effect,
    remainingBefore: r.effect.beforeRemaining,
    remainingAfter: r.effect.remaining,
    actualSpent: r.effect.spent,
    failureReason: r.result.status === "APPLIED" ? null : r.result.reason,
  };
}
function checkPage(limit = 50) {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PERSISTENT_QUERY_ITEMS)
    throw Error("INVALID_AGENT_KEY_PAGE");
  return limit;
}
function scopeId(scope: string): string {
  return createHash("sha256").update(scope).digest("hex");
}
function cursor(scope: string, after: unknown): string {
  return Buffer.from(JSON.stringify([scopeId(scope), after])).toString("base64url");
}
function afterCursor(raw: string | undefined, scope: string): unknown {
  if (raw === undefined) return null;
  if (
    typeof raw !== "string" ||
    raw.length > MAX_PERSISTENT_QUERY_CURSOR_LENGTH ||
    !/^[A-Za-z0-9_-]+$/.test(raw)
  )
    throw Error("INVALID_AGENT_KEY_CURSOR");
  const value: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  if (!Array.isArray(value) || value.length !== 2) throw Error("INVALID_AGENT_KEY_CURSOR");
  const [bound, after] = value;
  if (bound !== scopeId(scope)) throw Error("STALE_AGENT_KEY_CURSOR");
  return after;
}

function liveGrant(g: Record<string, unknown>, height: number): GrantView {
  const status =
    g.epoch !== (g.current_epoch ?? "00".repeat(32))
      ? "OLD_EPOCH"
      : height <= Number(g.height)
        ? "IMMATURE"
        : height > Number(g.expiry)
          ? "EXPIRED"
          : "ACTIVE";
  return {
    id: String(g.id),
    owner: String(g.owner),
    agent: String(g.agent),
    assetId: String(g.asset),
    remaining: String(g.remaining),
    remainingBeforeEnd: null,
    endedAt: null,
    status,
  };
}

interface ReadView {
  view: AgentKeyView;
  activeSchema: boolean;
  deliveryActive?: boolean;
}
type Session = <T>(read: (state: ReadView) => T) => T;

/** Only returned to an explicit local read-only handle. Each call holds a single SQLite read transaction. */
export class SqliteAgentKeyQuery implements LocalAgentKeyQuery {
  constructor(
    private readonly db: DatabaseSync,
    private readonly session: Session,
    private readonly ordinary: (txid: string) => BlockOutcomeContract | null,
  ) {}

  /** One read transaction, including the epoch, revision, and pre-payment balance.
   * A removed grant can leave a group marker, so read the two independently. */
  context(owner:string,agent:string,assetId:string){
    id(owner);id(agent);id(assetId);
    return this.session(({view,activeSchema})=>{
      if(!activeSchema || view.sourceStatus!=="READY" || view.activationHeight===null ||
         view.height===null || view.height<view.activationHeight)throw Error("AGENT_KEY_CONTEXT_UNAVAILABLE");
      const row=this.db.prepare("SELECT * FROM agent_key_grants WHERE owner=? AND agent=? AND asset=?").get(owner,agent,assetId);
      const epoch=String(this.db.prepare("SELECT epoch FROM agent_key_epochs WHERE owner=?").get(owner)?.epoch??"00".repeat(32));
      const group=this.db.prepare("SELECT revision FROM agent_key_groups WHERE owner=? AND agent=? AND asset=?").get(owner,agent,assetId);
      if(row && !group)throw Error("AGENT_KEY_GROUP_INCOMPLETE");
      const revision=String(group?.revision??"00".repeat(32));
      const balance=String(this.db.prepare("SELECT balance FROM balances WHERE asset_id=? AND account_key=?").get(assetId,owner)?.balance??"0");
      const result={view,owner,agent,assetId,epoch,revision,balance};
      if(!row)return {...result,grant:null};
      const origin=this.origin(String(row.id),Number(row.height),owner,agent,assetId);
      return {...result,grant:{id:String(row.id),cap:String(row.cap),remaining:String(row.remaining),grantE:String(row.epoch),
        height:origin.height,expiry:Number(row.expiry),txid:origin.txid,blockHash:origin.blockHash,txIndex:origin.txIndex}};
    });
  }
  private origin(grantId:string,height:number,owner:string,agent:string,assetId:string){
    const rows=this.db.prepare("SELECT * FROM agent_key_results WHERE grant_id=? AND height=? ORDER BY tx_index")
      .iterate(grantId,height);
    let origin:AgentKeyReceipt|undefined;
    for(const raw of rows){
      const r=readReceipt(raw);
      if(r.result.status!=="APPLIED" || r.result.operation!=="delegate")continue;
      if(origin || r.result.assetId!==assetId || r.result.signingAccount!==owner || r.effect.agent!==agent)
        throw Error("AGENT_KEY_PAYMENT_ORIGIN_MISMATCH");
      origin=r;
    }
    if(!origin)throw Error("AGENT_KEY_PAYMENT_ORIGIN_UNKNOWN");
    return origin;
  }

  private oneTx(ctx: ReadView, txid: string, at?: AgentKeyPosition): AgentKeyTransactionView {
    id(txid);
    if (ctx.view.height === null) return unknown();
    const row = ctx.activeSchema
      ? this.db.prepare("SELECT * FROM agent_key_results WHERE txid=?").get(txid)
      : undefined;
    const r = row ? readReceipt(row) : null;
    const p = r ? pos(r) : null;
    const legacy = r ? null : this.ordinary(txid);
    const position =
      p ??
      (legacy
        ? { height: legacy.blockHeight, blockHash: legacy.blockHash, txIndex: legacy.txIndex, txid }
        : null);
    if (
      !position ||
      position.height > ctx.view.height ||
      (at &&
        (at.height !== position.height ||
          at.blockHash !== position.blockHash ||
          at.txIndex !== position.txIndex ||
          at.txid !== txid))
    )
      return unknown();
    if (r) return confirmed(r);
    return {
      position,
      status: legacy!.result.status,
      result: legacy!.result as AgentKeyTransactionView["result"],
      verifiedAssetId: legacy!.result.status === "APPLIED" ? (legacy!.result.assetId ?? null) : null,
      effect: null,
      remainingBefore: null,
      remainingAfter: null,
      actualSpent: "0",
      failureReason: legacy!.result.status === "APPLIED" ? null : legacy!.result.reason,
    };
  }

  transaction(txid: string, at?: AgentKeyPosition) {
    return this.session((c) => ({ view: c.view, transaction: this.oneTx(c, txid, at) }));
  }

  private grantAt(ctx: ReadView, grantId: string): GrantView {
    id(grantId);
    const empty: GrantView = {
      id: grantId,
      owner: null,
      agent: null,
      assetId: null,
      status: "UNKNOWN",
      remaining: null,
      remainingBeforeEnd: null,
      endedAt: null,
    };
    if (!ctx.activeSchema || ctx.view.height === null) return empty;
    const g = this.db
      .prepare(
        `SELECT g.*,e.epoch current_epoch FROM agent_key_grants g LEFT JOIN agent_key_epochs e ON e.owner=g.owner WHERE g.id=?`,
      )
      .get(grantId);
    if (g) return liveGrant(g, ctx.view.height);
    const end = this.db
      .prepare(
        "SELECT * FROM agent_key_results WHERE terminal_id=? ORDER BY height DESC,tx_index DESC LIMIT 1",
      )
      .get(grantId);
    if (!end) return empty;
    const r = readReceipt(end),
      replaced = r.effect.replacedGrantId === grantId;
    const status = replaced ? "REPLACED" : r.effect.disposition;
    if (status !== "REPLACED" && status !== "EXHAUSTED" && status !== "REVOKED" && status !== "CLEANED")
      throw Error("AGENT_KEY_TERMINAL_EVIDENCE_MISMATCH");
    return {
      id: grantId,
      owner: r.result.debitedAccount,
      agent: r.effect.agent,
      assetId: r.result.assetId,
      status,
      remaining: status === "EXHAUSTED" ? "0" : null,
      remainingBeforeEnd: replaced ? r.effect.replacedRemaining : r.effect.beforeRemaining,
      endedAt: pos(r),
    };
  }
  grant(grantId: string) {
    return this.session((c) => ({ view: c.view, grant: this.grantAt(c, grantId) }));
  }

  /** Only APPLIED payment receipts. A consumed/replaced grant need not be live.
   * Each index walk is bounded even for an account with a long history. */
  payments(account:string,limit:number,page?:string){
    id(account);checkPage(limit);
    return this.session(c=>{
      if(!c.activeSchema||c.view.height===null||c.view.sourceStatus!=="READY")throw Error("AGENT_KEY_CONTEXT_UNAVAILABLE");
      const scope=JSON.stringify([c.view,"payments",account]);
      const after=afterCursor(page,scope);
      if(after!==null&&(!Array.isArray(after)||after.length!==2||
        !after.every(n=>Number.isSafeInteger(n)&&n>=0&&n<=0xffffffff)))throw Error("INVALID_AGENT_KEY_CURSOR");
      const [h,i]=after??[c.view.height,0x100000000];
      const rows=(column:"signingAccount"|"debitedAccount")=>this.db.prepare(`SELECT * FROM agent_key_results
        WHERE json_extract(record_json,'$.result.operation')='transfer_for' AND json_extract(record_json,'$.result.status')='APPLIED'
        AND json_extract(record_json,'$.result.${column}')=? AND (height,tx_index)<(?,?)
        ORDER BY height DESC,tx_index DESC LIMIT ?`).all(account,h,i,limit+1);
      const receipts=[...rows("signingAccount"),...rows("debitedAccount")].map(readReceipt);
      receipts.sort((a,b)=>b.height-a.height||b.txIndex-a.txIndex);
      const seen=new Set<string>();
      const items=receipts.slice(0,limit).map(r=>{
        if(r.height>c.view.height!||r.result.operation!=="transfer_for"||r.result.status!=="APPLIED"||
           (r.result.signingAccount!==account&&r.result.debitedAccount!==account)||seen.has(r.txid))
           throw Error("AGENT_KEY_PAYMENT_SCOPE");
        seen.add(r.txid);
        return confirmed(r);
      });
      const last=receipts[limit-1];
      return {view:c.view,items,nextCursor:receipts.length>limit&&last?cursor(scope,[last.height,last.txIndex]):null};
    });
  }

  ownerAssets(owner:string,limit:number,page?:string) {
    id(owner);checkPage(limit);
    return this.session(c=>{
      if(!c.activeSchema||c.view.height===null||c.view.sourceStatus!=="READY")throw Error("AGENT_KEY_CONTEXT_UNAVAILABLE");
      const scope=JSON.stringify([c.view,"owner-assets",owner]);
      const after=afterCursor(page,scope);
      if(after!==null)id(String(after));
      const rows=this.db.prepare("SELECT asset_id,balance FROM balances WHERE account_key=? AND asset_id>? ORDER BY asset_id LIMIT ?")
        .all(owner,after===null?"":String(after),limit+1);
      const balances=new Map<string,string>();
      for(const r of rows){
        if(typeof r.balance!=="string"||!/^[1-9][0-9]{0,38}$/.test(r.balance)||BigInt(r.balance)>=(1n<<128n))
          throw Error("AGENT_KEY_BALANCE_INVALID");
        balances.set(id(String(r.asset_id)),r.balance);
      }
      if(c.deliveryActive){
        // Seek once per distinct asset. Never enumerate every fragment or
        // allow a delivery-only asset to become an ordinary balance.
        const next=this.db.prepare("SELECT asset FROM delivery_outputs INDEXED BY delivery_owner WHERE owner=? AND asset>? ORDER BY asset LIMIT 1");
        let key=after===null?"":String(after);
        for(let n=0;n<=limit;n++){
          const row=next.get(owner,key);
          if(!row)break;
          const value=id(String(row.asset));
          if(value<=key)throw Error("AGENT_KEY_BALANCE_INVALID");
          key=value;
          if(!balances.has(key))balances.set(key,"0");
        }
      }
      const items=[...balances.keys()].sort().slice(0,limit).map(assetId=>({assetId,balance:balances.get(assetId)!}));
      return {view:c.view,items,nextCursor:balances.size>limit?cursor(scope,items.at(-1)!.assetId):null};
    });
  }

  list(input: GrantListRequest) {
    return this.session((c) => {
      if (input.role !== "owner" && input.role !== "agent") throw Error("INVALID_AGENT_KEY_ROLE");
      id(input.account);
      if (input.assetId !== undefined) id(input.assetId);
      const limit = checkPage(input.limit),
        scope = JSON.stringify([
          c.view,
          "list",
          input.role,
          input.account,
          input.assetId ?? null,
          !!input.activeOnly,
        ]);
      const after = afterCursor(input.cursor, scope);
      if (after !== null) id(String(after));
      if (!c.activeSchema || c.view.height === null) return { view: c.view, items: [], nextCursor: null };
      const role = input.role === "owner" ? "owner" : "agent",
        args: (string | number)[] = [input.account, String(after ?? "")];
      let filter = "";
      if (input.assetId) {
        filter += " AND g.asset=?";
        args.push(input.assetId);
      }
      if (input.activeOnly) {
        filter += " AND g.height<? AND g.expiry>=? AND g.epoch=COALESCE(e.epoch,?)";
        args.push(c.view.height, c.view.height, "00".repeat(32));
      }
      const rows = this.db
        .prepare(
          `SELECT g.*,e.epoch current_epoch FROM agent_key_grants g LEFT JOIN agent_key_epochs e ON e.owner=g.owner WHERE g.${role}=? AND g.id>?${filter} ORDER BY g.id LIMIT ?`,
        )
        .all(...args, limit + 1);
      const items = rows.slice(0, limit).map((row) => liveGrant(row, c.view.height!));
      return {
        view: c.view,
        items,
        nextCursor: rows.length > limit ? cursor(scope, items.at(-1)!.id) : null,
      };
    });
  }

  history(input: GrantHistoryRequest) {
    return this.session((c) => {
      id(input.grantId);
      const limit = checkPage(input.limit),
        scope = JSON.stringify([c.view, "history", input.grantId]);
      const after = afterCursor(input.cursor, scope);
      if (
        after !== null &&
        (!Array.isArray(after) ||
          after.length !== 2 ||
          !after.every((n) => Number.isSafeInteger(n) && n >= 0))
      )
        throw Error("INVALID_AGENT_KEY_CURSOR");
      if (!c.activeSchema) return { view: c.view, items: [], nextCursor: null };
      const point = after as number[] | null;
      const rows = this.db
        .prepare(
          "SELECT * FROM agent_key_results WHERE grant_id=? AND (height,tx_index)>(?,?) ORDER BY height,tx_index LIMIT ?",
        )
        .all(input.grantId, point?.[0] ?? -1, point?.[1] ?? -1, limit + 1);
      const items = rows.slice(0, limit).map((r) => confirmed(readReceipt(r))),
        p = items.at(-1)?.position;
      return {
        view: c.view,
        items,
        nextCursor: rows.length > limit && p ? cursor(scope, [p.height, p.txIndex]) : null,
      };
    });
  }

  pending(txid: string, grantId?: string) {
    return this.session((c) => {
      const known = this.oneTx(c, txid);
      return {
        view: c.view,
        confirmed: known,
        confirmedGrant: grantId ? this.grantAt(c, grantId) : null,
        pending:
          known.status === "UNKNOWN"
            ? {
                status: "PENDING" as const,
                source: "CALLER_REFERENCE" as const,
                remainingAfter: null,
                actualSpent: null,
                failureReason: null,
              }
            : null,
      };
    });
  }
}
