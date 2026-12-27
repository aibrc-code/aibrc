import type { DatabaseSync } from "node:sqlite";

export interface ProjectionIncident {
  height: number;
  blockHash: string;
  txid: string | null;
  reason: string;
  relatedHeights?: number[];
}

// Record once per immutable coordinate. The separate sparse height key follows
// the canonical chain and is removed only by positive repair, rewind or rebuild.
export const INCIDENT_PREFIX = "query_projection_mismatch/";
export const GAP_PREFIX = "query_projection_gap/";

export class ProjectionCoverageUnknownError extends Error {
  constructor() { super("SQLITE_QUERY_PROJECTION_COVERAGE_UNKNOWN"); }
}
export function gapKey(height: number): string {
  return GAP_PREFIX + (height < 0 ? "" : height.toString().padStart(16, "0"));
}

function storeIncident(db: DatabaseSync, incident: ProjectionIncident): boolean {
  const key = INCIDENT_PREFIX + incident.height + "/" + incident.blockHash;
  const inserted = db
    .prepare("INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING")
    .run(key, JSON.stringify(incident)).changes;
  return Number(inserted) === 1;
}

export function recordProjectionIncident(
  db: DatabaseSync,
  incident: ProjectionIncident,
  replayOnly = false,
): boolean {
  const inserted = storeIncident(db, incident);
  db.prepare(
    `INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value
    WHERE metadata.value != excluded.value`,
  ).run(gapKey(incident.height), incident.blockHash + (replayOnly ? "/replay" : ""));
  return inserted;
}

export function hasProjectionGap(db: DatabaseSync, from: number, to: number): boolean {
  return !!db
    .prepare("SELECT 1 FROM metadata WHERE key BETWEEN ? AND ? LIMIT 1")
    .get(gapKey(from), gapKey(to));
}

/** SQLite-local metadata in explicit legacy JSON exports only. Native backups already carry these rows. */
interface ArchivedIncident extends ProjectionIncident {
  gap: "open" | "replay" | null;
}
export interface ProjectionArchive {
  queryProjectionIncidents?: ArchivedIncident[];
  /** Only a legacy transfer's height is known. A later positive block replay can resolve it. */
  queryProjectionUnanchoredHeights?: number[];
}

export function exportProjectionIncidents(db: DatabaseSync): ProjectionArchive {
  const rows = db
    .prepare("SELECT value FROM metadata WHERE key GLOB ? ORDER BY key")
    .all(INCIDENT_PREFIX + "*");
  if (!rows.length) return {};
  const unknown = db
    .prepare("SELECT key FROM metadata WHERE key GLOB ? AND value='unanchored' ORDER BY key")
    .all(GAP_PREFIX + "*");
  const lookup = db.prepare("SELECT value FROM metadata WHERE key=?");
  return {
    ...(unknown.length
      ? {
          queryProjectionUnanchoredHeights: unknown.map((row) =>
            Number(String(row.key).slice(GAP_PREFIX.length)),
          ),
        }
      : {}),
    queryProjectionIncidents: rows.map((row) => {
      const incident = JSON.parse(String(row.value)) as ProjectionIncident;
      const active = lookup.get(gapKey(incident.height))?.value;
      const gap =
        active === incident.blockHash ? "open" : active === incident.blockHash + "/replay" ? "replay" : null;
      return { ...incident, gap };
    }),
  };
}

export function restoreProjectionIncidents(
  db: DatabaseSync,
  rows: ArchivedIncident[],
  unknown: number[] | undefined,
  tipHeight: number,
): void {
  if (!Array.isArray(rows) || (unknown !== undefined && (!Array.isArray(unknown) || !rows.length)))
    throw Error("SQLITE_INVALID_QUERY_INCIDENT_ARCHIVE");
  for (const h of unknown ?? []) {
    if (!Number.isSafeInteger(h) || h < 0 || h > tipHeight)
      throw Error("SQLITE_INVALID_QUERY_INCIDENT_ARCHIVE");
    db.prepare("INSERT INTO metadata(key,value) VALUES(?,'unanchored')").run(gapKey(h));
  }
  for (const row of rows) {
    if (
      !row ||
      !Number.isSafeInteger(row.height) ||
      row.height < 0 ||
      !/^[0-9a-f]{64}$/.test(row.blockHash) ||
      !(row.txid === null || /^[0-9a-f]{64}$/.test(row.txid)) ||
      typeof row.reason !== "string" ||
      ![null, "open", "replay"].includes(row.gap) ||
      (row.gap !== null && row.height > tipHeight)
    ) {
      throw Error("SQLITE_INVALID_QUERY_INCIDENT_ARCHIVE");
    }
    const { gap, ...incident } = row;
    storeIncident(db, incident);
    if (gap !== null)
      db.prepare("INSERT INTO metadata(key,value) VALUES(?,?)").run(
        gapKey(row.height),
        row.blockHash + (gap === "replay" ? "/replay" : ""),
      );
  }
}

export function warnProjectionIncidents(incidents: readonly ProjectionIncident[]): void {
  for (const incident of incidents) {
    // The committed diagnostic is the durable alert. A broken stderr sink
    // must not turn an already-committed canonical block into a failed save.
    try {
      console.warn(JSON.stringify({ event: "INDEXER_QUERY_PROJECTION_MISMATCH", height: incident.height }));
    } catch {
      /* The operator can still read the original incident from metadata. */
    }
  }
}
