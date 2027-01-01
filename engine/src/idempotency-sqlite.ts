// Idempotency receipts in SQLite, for when no Python writes them. The database is a file at
// `.idempotency`, the path where Python and `file-flock` need a directory. One path cannot be both:
// once SQLite owns `.idempotency`, Python's `os.makedirs` raises FileExistsError, and a clean
// legacy directory migrates recoverably to SQLite via `idempotency-migrate.ts`.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import * as migrate from "./idempotency-migrate.ts";
import {
  attempt,
  parseReceipt,
  refused,
  settle,
  type IdempotencyBackend,
} from "./idempotency-receipt.ts";
import { deadline, ensurePrivateFile, locked } from "./index-store/locks.ts";
import { openWithJournalRetry } from "./projection/sqlite.ts";

export { encode, isDurableFailure } from "./idempotency-receipt.ts";
export type { Completion, IdempotencyBackend, Outcome, Revalidate } from "./idempotency-receipt.ts";

export const BACKEND_ENV = "AO_IDEMPOTENCY_BACKEND";
// As long as file-flock waits. One lock serves every key, held until the mutation ends.
const LOCK_WAIT = { timeout: 20000, min: 5, max: 25 };
const FOREIGN = "not a receipt store of this version";

/** Creates the table in an empty database, or requires exactly the table this version creates. */
function ownSchema(db: DatabaseSync): void {
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  const objects = db.prepare("SELECT sql FROM sqlite_schema ORDER BY rowid").all();
  if (version === 0 && objects.length === 0) {
    db.exec(
      `BEGIN IMMEDIATE; ${migrate.RECEIPTS_TABLE}; PRAGMA user_version=${migrate.SCHEMA_VERSION}; COMMIT;`,
    );
    return;
  }
  if (!migrate.hasOwnSchema(db)) throw new Error(FOREIGN);
}

function openReceipts(path: string): DatabaseSync {
  ensurePrivateFile(path);
  if (!migrate.checkSqliteHeader(path, true)) throw new Error(FOREIGN);
  return openWithJournalRetry(path, 1000, (db) => {
    db.exec("PRAGMA busy_timeout=5000");
    ownSchema(db);
    // A reservation must survive a power loss once its mutation starts: EXTRA also syncs the
    // directory after the rollback journal is deleted.
    db.exec("PRAGMA synchronous=EXTRA");
    return db;
  });
}

/** How far a call got. A stop at any of them wrote nothing, and each needs another next step. */
type Progress = { step: "lock" | "store" | "stored result" | "write" | "deferral" | "legacy-busy" };
const wrote = ({ step }: Progress): boolean => step === "write";

function slotOf(db: DatabaseSync, path: string, name: string, reached: Progress) {
  let writtenMs = 0;
  return {
    path,
    read: () => {
      const row = db
        .prepare("SELECT body, finished, written_ms FROM receipts WHERE name = ?")
        .get(name);
      if (row === undefined) return undefined;
      const { body, finished, written_ms: written } = row;
      if (typeof body !== "string" || typeof written !== "number") throw new Error("invalid row");
      writtenMs = written;
      const { fingerprint, ledger, result, outputs, range } = parseReceipt(body);
      // A damaged row whose flag and body disagree may hide an effect: treat it as interrupted.
      const whole = finished === 1 ? result : undefined;
      if (whole !== undefined) reached.step = "stored result";
      return { fingerprint, ledger, result: whole, outputs, range };
    },
    written: () => writtenMs,
    write: (text: string, finished: boolean) => {
      reached.step = "write";
      const insert = db.prepare(
        "INSERT OR REPLACE INTO receipts (name, body, finished, written_ms) VALUES (?, ?, ?, ?)",
      );
      insert.run(name, text, finished ? 1 : 0, Date.now());
    },
  };
}

function isFinished(body: unknown): boolean {
  try {
    return typeof body === "string" && parseReceipt(body).result !== undefined;
  } catch {
    return false;
  }
}

/** Deletes expired receipts whose flag and body both say the mutation finished. */
function sweep(db: DatabaseSync, expiry: number): void {
  try {
    const expired = db
      .prepare("SELECT name, body FROM receipts WHERE finished = 1 AND written_ms <= ?")
      .all(expiry);
    const remove = db.prepare("DELETE FROM receipts WHERE name = ?");
    for (const { name, body } of expired)
      if (typeof name === "string" && isFinished(body)) remove.run(name);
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
  const name = createHash("sha256").update(key).digest("hex");
  const expiry = Date.now() - days * 86400000;
  const lock = `${root}.lock.sqlite`;
  const reached: Progress = { step: "lock" };
  const stopFor = (reason: "busy" | "damaged" | "deferral") => {
    reached.step = reason === "busy" ? "legacy-busy" : reason === "deferral" ? "deferral" : "store";
    return undefined;
  };
  const outcome = attempt((state) => {
    if (lstatSync(lock, { throwIfNoEntry: false }) === undefined) {
      const pre = migrate.prepareCommonStore(root, name, options.admit, true);
      if (!pre.ok) return stopFor(pre.reason);
    }
    if (lstatSync(dirname(root), { throwIfNoEntry: false }) === undefined)
      mkdirSync(dirname(root), { mode: 0o700, recursive: true });
    return locked(lock, deadline(LOCK_WAIT), () => {
      reached.step = "store";
      const ready = migrate.prepareCommonStore(root, name, options.admit);
      if (!ready.ok) return stopFor(ready.reason);
      const db = openReceipts(root);
      const run = () => {
        reached.step = "store";
        const output = invoke();
        // A handler can swallow a failed reservation and defer: that is the store's failure.
        if (output === undefined && !wrote(reached)) reached.step = "deferral";
        return output;
      };
      try {
        const slot = slotOf(db, root, name, reached);
        const settled = settle(slot, expiry, reservation, run, options, state);
        if (settled !== undefined && "result" in settled) sweep(db, expiry);
        return settled;
      } finally {
        db.close();
      }
    });
  });
  if (outcome !== undefined) return outcome;
  if (reached.step === "lock")
    return refused(`check ${lock} and retry with the same idempotency key: it is busy or unusable`);
  if (reached.step === "legacy-busy")
    return refused(
      `wait for active keyed operations using ${root} to finish and retry the same command`,
    );
  if (reached.step === "stored result")
    return refused(
      "inspect the recorded result and the current gate state, then decide again with a new --idempotency-key: only Python can check whether this stored success still stands, and it cannot use SQLite receipts",
    );
  if (reached.step === "deferral")
    return refused(
      `run this command without --idempotency-key: nothing was written, and only Python runs this form, which cannot use ${root}`,
    );
  return refused(`inspect ${root} before retrying the mutation: it is not a usable receipt store`);
};
