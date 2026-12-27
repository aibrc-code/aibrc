import type {
  ApplyResult,
  AgentKeyResult,
  AgentKeyEffect,
  NetworkId,
  AssetLocator,
  ProtocolState,
  TransactionContext,
} from "@aibrc/protocol";

export interface OfflineTransactionMetadata {
  /** Verified from the raw transaction even when no marker needs resolved scripts. */
  readonly deliveryPoints?: readonly (import("@aibrc/protocol").DeliveryPoint | null)[];
  readonly inputAuthorizationRuleId: string;
  readonly txIndex: number;
  readonly txidDisplayBytes: string;
  readonly payloadSource: { readonly kind: "CANONICAL_OUTPUT_EXTRACTION" };
  readonly bitcoinTransactionContext: {
    /** Trusted logical sources without raw bytes supply the original Bitcoin count separately. */
    readonly originalInputCount?: number;
    readonly inputs: TransactionContext["inputs"];
    readonly outputs: ReadonlyArray<
      Omit<TransactionContext["outputs"][number], "valueSats"> & { readonly valueSats: bigint | string }
    >;
  };
}

export interface IndexedAssetRecord {
  readonly assetId: string;
  readonly name: string;
  readonly compactLocatorHex: string;
  readonly locator: AssetLocator;
  readonly deployTxidDisplayBytes: string;
  readonly deployHeight: number;
  readonly deployTxIndex: number;
  readonly deployerAccount: string;
  readonly ownerAccount: string;
  readonly totalSupply: bigint;
}

export interface IndexedTransferAllocation {
  readonly receiverAccount: string;
  readonly amount: bigint;
}

export interface IndexedTransferRecord {
  readonly txidDisplayBytes: string;
  readonly blockHeight: number;
  readonly txIndex: number;
  readonly assetId: string;
  readonly senderAccount: string;
  readonly allocations: readonly IndexedTransferAllocation[];
}

export interface TransactionOutcome {
  readonly txidDisplayBytes: string;
  readonly txIndex: number;
  readonly result: ApplyResult | AgentKeyResult;
  readonly agentKeyEffect?: AgentKeyEffect;
  readonly paymentTerms?: import("@aibrc/protocol").PaymentTerms;
}

export interface AgentKeySchedule {
  readonly activationHeight: number;
  readonly protocolManifestSha256: string;
}

export interface AgentKeyProvenance extends AgentKeySchedule {
  readonly network: NetworkId;
}

export interface CanonicalTip {
  readonly height: number;
  readonly hash: string;
}

export interface IndexerConsensusState {
  readonly protocolState: ProtocolState;
  readonly indexedAssets: ReadonlyMap<string, IndexedAssetRecord>;
  readonly transferRecords: readonly IndexedTransferRecord[];
  readonly canonicalTip: CanonicalTip | null;
  readonly lastVerifiedHeight: number | null;
  readonly stateHash: string;
  readonly lastBlockOutcomes: readonly TransactionOutcome[];
}

export interface SerializedEngineSnapshot {
  /** The ordinary state bytes remain separate from the canonical D row stream. */
  readonly deliveryScope?: Readonly<{ activationHeight:number; network:NetworkId }>;
  /** Appears on rollback tokens only. */
  readonly deliveryUndo?: readonly import("./delivery-block.js").DeliveryEdit[];
  readonly agentKey?: AgentKeyProvenance;
  readonly schemaVersion: 1 | 2;
  readonly inputAuthorizationRuleId: string;
  readonly protocolStateHex: string;
  readonly indexedAssets: ReadonlyArray<{
    readonly assetId: string;
    readonly name: string;
    readonly compactLocatorHex: string;
    readonly locator: AssetLocator;
    readonly deployTxidDisplayBytes: string;
    readonly deployHeight: number;
    readonly deployTxIndex: number;
    readonly deployerAccount: string;
    readonly ownerAccount: string;
    readonly totalSupply: string;
  }>;
  /** V1 explicit exports/reference snapshots contain history; persistent v2 is []. */
  readonly transferRecords: ReadonlyArray<{
    readonly txidDisplayBytes: string;
    readonly blockHeight: number;
    readonly txIndex: number;
    readonly assetId: string;
    readonly senderAccount: string;
    readonly allocations: ReadonlyArray<{ readonly receiverAccount: string; readonly amount: string }>;
  }>;
  readonly canonicalTip: CanonicalTip | null;
  readonly lastVerifiedHeight: number | null;
  readonly stateHash: string;
  readonly lastBlockOutcomes: readonly TransactionOutcome[];
}
