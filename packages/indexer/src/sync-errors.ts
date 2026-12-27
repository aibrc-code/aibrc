import { LocalStorageError, retryableLocalStorageCode } from "./storage/storage-errors.js";

import { IndexerInputUnavailableError } from "./core/types.js";

export type SyncErrorClassification =
  | "TRANSIENT_SYNC_ERROR"
  | "CONSENSUS_STATE_ERROR";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const TRANSIENT_RPC_ERROR = /^(?:SIGNET|INDEXER)_RPC_ERROR:(?:-28|[45][0-9]{2}):/;

/** Only these runtime wrappers declare their first cause authoritative. Never
 * search arbitrary AggregateErrors for any convenient retryable child. */
function primarySyncFailure(error: unknown): unknown {
  const visited = new Set<unknown>();
  while (error instanceof Error && !visited.has(error)) {
    visited.add(error);
    if (error instanceof LocalStorageError) return error;
    if (error.message === "SQLITE_FAILURE_STATE_NOT_DURABLE" && error.cause !== undefined) {
      error = error.cause;
    } else return error;
  }
  return error;
}

export function classifySyncError(error: unknown): SyncErrorClassification {
  const primary = primarySyncFailure(error);
  if (retryableLocalStorageCode(primary) !== null || primary instanceof IndexerInputUnavailableError) return "TRANSIENT_SYNC_ERROR";
  // A known local boundary with an unknown/explicitly corrupt numeric code
  // must not fall through to the RPC text rules.
  if (primary instanceof LocalStorageError || primary instanceof Error
    && (primary as Error & {code?:unknown}).code === "ERR_SQLITE_ERROR") return "CONSENSUS_STATE_ERROR";
  const message = errorMessage(error);
  return /^(?:SIGNET|INDEXER)_RPC_UNAVAILABLE(?::|$)/.test(message)
    || TRANSIENT_RPC_ERROR.test(message)
    || message === "SIGNET_RPC_TIMEOUT"
    || message === "INDEXER_RPC_TIMEOUT"
    ? "TRANSIENT_SYNC_ERROR"
    : "CONSENSUS_STATE_ERROR";
}
