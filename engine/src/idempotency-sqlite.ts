// Idempotency receipts in SQLite, for when no Python writes them. The database is a file at
// `.idempotency`, the path where Python and `file-flock` need a directory. One path cannot be both,
// so whichever store comes first owns it and the other one fails before its mutation: Python's
// `os.makedirs` raises FileExistsError, and this store refuses a directory.
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

import {
  attempt,
  parseReceipt,
  refused,
  settle,
  type IdempotencyBackend,
} from "./idempotency-receipt.ts";
import { deadline, ensurePrivateFile, locked } from "./index-store/locks.ts";
import { openWithJournalRetry } from "./projection/sqlite.ts";

export const BACKEND_ENV = "AO_IDEMPOTENCY_BACKEND";
// As long as file-flock waits. One lock serves every key, held until the mutation ends.
const LOCK_WAIT = { timeout: 20000, min: 5, max: 25 };
const SCHEMA_VERSION = 1;
const SCHEMA = `
  CREATE TABLE receipts (
    name TEXT PRIMARY KEY,
    body TEXT NOT NULL,
    finished INTEGER NOT NULL CHECK (finished IN (0, 1)),
    written_ms INTEGER NOT NULL
  ) STRICT;
  PRAGMA user_version=${SCHEMA_VERSION};
`;

function createSchema(db: DatabaseSync): void {
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  if (version === SCHEMA_VERSION) return;
  if (version !== 0 || db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get() !== undefined)
    throw new Error("not a receipt store of this version");
  db.exec(`BEGIN IMMEDIATE; ${SCHEMA} COMMIT;`);
}

function openReceipts(path: string): DatabaseSync {
  ensurePrivateFile(path);
  return openWithJournalRetry(path, 1000, (db) => {
    // A reservation must survive a power loss once its mutation starts: EXTRA also syncs the
    // directory after the rollback journal is deleted.
    db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=EXTRA");
    createSchema(db);
    return db;
  });
}

function slotOf(db: DatabaseSync, path: string, name: string) {
  let writtenMs = 0;
  return {
    path,
    read: () => {
      const row = db.prepare("SELECT body, written_ms FROM receipts WHERE name = ?").get(name);
      if (row === undefined) return undefined;
      const { body, written_ms: written } = row;
      if (typeof body !== "string" || typeof written !== "number") throw new Error("invalid row");
      writtenMs = written;
      return parseReceipt(body);
    },
    written: () => writtenMs,
    write: (text: string, finished: boolean) => {
      const insert = db.prepare("INSERT OR REPLACE INTO receipts VALUES (?, ?, ?, ?)");
      insert.run(name, text, finished ? 1 : 0, Date.now());
    },
  };
}

function sweep(db: DatabaseSync, expiry: number): void {
  try {
    db.prepare("DELETE FROM receipts WHERE finished = 1 AND written_ms <= ?").run(expiry);
  } catch {
    // Cleanup is opportunistic: it must not turn a committed mutation into a retry.
  }
}

/** Never undefined: Python would use a receipt directory of its own. */
export const sqliteReceipts: IdempotencyBackend = (
  root,
  key,
  days,
  reservation,
  invoke,
  options = {},
) => {
  if (statSync(root, { throwIfNoEntry: false })?.isDirectory() === true)
    return refused(`unset ${BACKEND_ENV} and retry: ${root} holds receipts Python shares`);
  const name = createHash("sha256").update(key).digest("hex");
  const expiry = Date.now() - days * 86400000;
  const lock = `${root}.lock.sqlite`;
  const reached = { store: false, handler: false };
  const outcome = attempt((state) =>
    locked(lock, deadline(LOCK_WAIT), () => {
      reached.store = true;
      const db = openReceipts(root);
      const run = () => {
        reached.handler = true;
        return invoke();
      };
      try {
        const slot = slotOf(db, root, name);
        const settled = settle(slot, expiry, reservation, run, options, state);
        if (settled !== undefined && "result" in settled) sweep(db, expiry);
        return settled;
      } finally {
        db.close();
      }
    }),
  );
  if (outcome !== undefined) return outcome;
  if (!reached.store)
    return refused(`check ${lock} and retry with the same idempotency key: it is busy or unusable`);
  if (!reached.handler)
    return refused(
      `inspect ${root} before retrying the mutation: it is not a usable receipt store`,
    );
  return refused(
    `run this command without --idempotency-key: nothing was written, and only Python runs this form, which cannot use ${root}`,
  );
};
