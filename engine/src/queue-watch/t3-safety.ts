import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import type { decideNotice } from "./notice-decision.ts";

type Safety = Pick<Parameters<typeof decideNotice>[0], "target" | "listener">;
type Target = Safety["target"];
const prefix = "orchestration_v2_projection_";

// Even mode=ro can create sidecars on first access to a stopped WAL store.
// Check both file format bytes before SQLite opens the path. Never bypass WAL
// with immutable: a committed question may exist only in the log.
function safeFiles(path: string): boolean {
  if (!lstatSync(path).isFile()) return false;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const header = Buffer.alloc(20);
  try {
    if (!fstatSync(fd).isFile() || readSync(fd, header) !== header.length) return false;
  } finally {
    closeSync(fd);
  }
  if (header.toString("latin1", 0, 16) !== "SQLite format 3\0") return false;
  if (header[18] === 1 && header[19] === 1) return true;
  return (
    header[18] === 2 &&
    header[19] === 2 &&
    lstatSync(path + "-wal").isFile() &&
    lstatSync(path + "-shm").isFile()
  );
}

// rootpage excludes views and virtual tables. table_info omits generated
// columns, which could derive an apparently safe scalar from a payload.
function projections(db: DatabaseSync): boolean {
  const table = db.prepare(
    "SELECT 1 FROM main.sqlite_schema WHERE type='table' AND rootpage>0 AND name=?",
  );
  const required = {
    metadata: ["projection_name", "schema_version"],
    threads: ["thread_id", "archived_at", "deleted_at"],
    runtime_requests: ["thread_id", "kind", "status"],
  };
  return Object.entries(required).every(([suffix, columns]) => {
    const name = prefix + suffix;
    if (!table.get(name)) return false;
    const fields = db.prepare(`PRAGMA main.table_info(${name})`).all();
    return columns.every((key) => fields.some((field) => field["name"] === key));
  });
}

function questions(db: DatabaseSync, thread: string): Target {
  // Both response modes share this projection. NULL and new vocabulary
  // require a schema review, even when another row is a known approval.
  const row = db
    .prepare(`
    SELECT max(CASE
      WHEN kind COLLATE BINARY NOT IN ('command','file-read','file-change','mcp-elicitation',
        'permission','dynamic_tool_call','auth_refresh','user_input') OR kind IS NULL
        OR status COLLATE BINARY NOT IN ('pending','resolved','expired','cancelled')
        OR status IS NULL THEN 2
      WHEN kind='user_input' AND status='pending' THEN 1
    ELSE 0 END) AS severity
    FROM main.${prefix}runtime_requests
    WHERE thread_id COLLATE BINARY=?
  `)
    .get(thread);
  const severity = row?.["severity"];
  if (severity === null || severity === 0) return "clear";
  return severity === 1 ? "question" : "schema";
}

function inspect(db: DatabaseSync, thread: string): Target {
  db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN");
  if (!projections(db)) return "schema";
  const versions = db
    .prepare(`SELECT schema_version FROM main.${prefix}metadata
    WHERE projection_name COLLATE BINARY='thread-projections' LIMIT 2`)
    .all();
  if (versions.length !== 1 || versions[0]?.["schema_version"] !== 2) return "schema";

  const rows = db
    .prepare(`SELECT archived_at, deleted_at FROM main.${prefix}threads
    WHERE thread_id COLLATE BINARY=? LIMIT 2`)
    .all(thread);
  const row = rows[0];
  if (!row) return "target-missing";
  if (rows.length !== 1) return "schema";
  for (const date of [row["archived_at"], row["deleted_at"]]) {
    if (date === null) continue;
    return typeof date === "string" && Number.isFinite(Date.parse(date)) ? "gone" : "schema";
  }
  return questions(db, thread);
}

function snapshot(path: string, thread: string): Target {
  try {
    if (!safeFiles(path)) return "snapshot-unreadable";
    const db = new DatabaseSync(pathToFileURL(path).href + "?mode=ro", { readOnly: true });
    try {
      return inspect(db, thread);
    } finally {
      db.close(); // Ends the single read transaction on every exit.
    }
  } catch {
    return "snapshot-unreadable";
  }
}

/** No adapter means no observation. Never infer a receipt or a listener from activity. */
export function readT3Safety(database: string | null, thread: string): Safety | null {
  if (database === null) return null;
  return { target: snapshot(database, thread), listener: "unknown" };
}
