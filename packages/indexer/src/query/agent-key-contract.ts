import type { AgentKeyEffect, AgentKeyResult } from "@aibrc/protocol";

export interface AgentKeyView {
  network: number;
  sourceStatus: import("../core/types.js").IndexerStatus | null;
  rulesSha256: string;
  protocolManifestSha256: string | null;
  activationHeight: number | null;
  height: number | null;
  blockHash: string | null;
  stateHash: string | null;
}
export interface AgentKeyPosition {
  height: number;
  blockHash: string;
  txIndex: number;
  txid: string;
}
export interface GrantView {
  id: string;
  owner: string | null;
  agent: string | null;
  assetId: string | null;
  status:
    | "ACTIVE"
    | "IMMATURE"
    | "EXPIRED"
    | "OLD_EPOCH"
    | "EXHAUSTED"
    | "REVOKED"
    | "CLEANED"
    | "REPLACED"
    | "UNKNOWN";
  remaining: string | null;
  remainingBeforeEnd: string | null;
  endedAt: AgentKeyPosition | null;
}
export interface AgentKeyTransactionView {
  position: AgentKeyPosition | null;
  status: "APPLIED" | "NO_OP" | "UNKNOWN";
  result:
    (Pick<AgentKeyResult, "status" | "reason"> & Partial<Omit<AgentKeyResult, "status" | "reason">>) | null;
  /** A decoded prefix can name a coin before its grant/role is verified. */
  verifiedAssetId: string | null;
  effect: AgentKeyEffect | null;
  remainingBefore: string | null;
  remainingAfter: string | null;
  actualSpent: string | null;
  failureReason: string | null;
}
export interface GrantListRequest {
  role: "owner" | "agent";
  account: string;
  assetId?: string;
  activeOnly?: boolean;
  limit?: number;
  cursor?: string;
}
export interface GrantHistoryRequest {
  grantId: string;
  limit?: number;
  cursor?: string;
}
export type AgentGroupContext = Readonly<{
  view:AgentKeyView;owner:string;agent:string;assetId:string;
  epoch:string;revision:string;balance:string;
  grant:Readonly<{id:string;cap:string;remaining:string;grantE:string;height:number;expiry:number;txid:string;
    blockHash:string;txIndex:number}>|null;
}>;
export interface LocalAgentKeyQuery {
  /** Local session only. */
  payments?(account:string,limit:number,cursor?:string):{
    view:AgentKeyView;items:readonly AgentKeyTransactionView[];nextCursor:string|null;
  };
  ownerAssets?(owner:string,limit:number,cursor?:string):{
    view:AgentKeyView;items:readonly {assetId:string;balance:string}[];nextCursor:string|null;
  };
  context(owner:string,agent:string,assetId:string):AgentGroupContext;
  grant(id: string): { view: AgentKeyView; grant: GrantView };
  transaction(
    txid: string,
    position?: AgentKeyPosition,
  ): { view: AgentKeyView; transaction: AgentKeyTransactionView };
  list(input: GrantListRequest): { view: AgentKeyView; items: GrantView[]; nextCursor: string | null };
  history(input: GrantHistoryRequest): {
    view: AgentKeyView;
    items: AgentKeyTransactionView[];
    nextCursor: string | null;
  };
  pending(
    txid: string,
    grantId?: string,
  ): {
    view: AgentKeyView;
    confirmed: AgentKeyTransactionView;
    confirmedGrant: GrantView | null;
    pending: {
      status: "PENDING";
      source: "CALLER_REFERENCE";
      remainingAfter: null;
      actualSpent: null;
      failureReason: null;
    } | null;
  };
}
