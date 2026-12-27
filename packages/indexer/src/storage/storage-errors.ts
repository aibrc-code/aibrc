export type LocalStorageErrorSource = "sqlite" | "filesystem";

export interface LocalStorageSecondaryError {
  readonly phase: string;
  readonly error: unknown;
}

/**
 * Provenance from a local storage boundary, not an error-message classifier.
 * Only the first failure determines recovery; rollback/close failures are
 * retained for diagnostics and must not replace that primary failure.
 */
export class LocalStorageError extends Error {
  readonly source: LocalStorageErrorSource;
  readonly phase: string;
  readonly primary: unknown;
  readonly secondary: readonly LocalStorageSecondaryError[];

  constructor(
    primary: unknown,
    source: LocalStorageErrorSource,
    phase: string,
    secondary: readonly LocalStorageSecondaryError[] = [],
  ) {
    const previous = primary instanceof LocalStorageError ? primary : null;
    const first = previous ? previous.primary : primary;
    super(first instanceof Error ? first.message : "LOCAL_STORAGE_ERROR", { cause: first });
    this.name = "LocalStorageError";
    this.source = previous?.source ?? source;
    this.phase = previous?.phase ?? phase;
    this.primary = first;
    this.secondary = Object.freeze([...(previous?.secondary ?? []), ...secondary]
      .map((failure) => Object.freeze({ ...failure })));
  }
}

// Finite native codes, never message text or an arbitrary low-byte match.
// DATA(8202), CORRUPTFS(8458), unknown extensions and LOCKED_VTAB are absent.
const RETRYABLE_SQLITE_CODES = new Set([
  5, 261, 517, 773,
  6, 262,
  7, 13,
  8, 264, 520, 776, 1032, 1288, 1544,
  14, 270, 526, 782, 1038, 1294, 1550,
  10, ...Array.from({ length: 31 }, (_, index) => 10 + (index + 1) * 256),
]);
const RETRYABLE_FILESYSTEM_CODES = new Set([
  "EIO", "ENOSPC", "EAGAIN", "EBUSY", "EMFILE", "ENFILE",
  "EACCES", "EPERM", "EROFS",
]);

export function isKnownLocalFilesystemCode(code: unknown): code is string {
  return typeof code === "string" && RETRYABLE_FILESYSTEM_CODES.has(code);
}

/** A single policy shared by session invalidation and the follow-loop caller.
 * Native SQLite uses its own code/errcode; Node codes require this known local
 * wrapper. No arbitrary cause or secondary error can promote a fatal primary.
 */
export function retryableLocalStorageCode(error: unknown): string | null {
  const local = error instanceof LocalStorageError ? error : null;
  const primary = local ? local.primary : error;
  if (!(primary instanceof Error)) return null;
  const fields = primary as Error & { code?: unknown; errcode?: unknown };
  if (fields.code === "ERR_SQLITE_ERROR") {
    return typeof fields.errcode === "number" && Number.isSafeInteger(fields.errcode)
      && RETRYABLE_SQLITE_CODES.has(fields.errcode) ? `SQLITE_${fields.errcode}` : null;
  }
  if (local && (isKnownLocalFilesystemCode(fields.code)
    || fields.code === "ENOENT" && local.phase === "reopen.inspect")) return fields.code as string;
  return null;
}
