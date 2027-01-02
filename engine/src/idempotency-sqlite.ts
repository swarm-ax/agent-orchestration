// Idempotency receipts in SQLite, for when no Python writes them. The database is a file at
// `.idempotency`, the path where Python and `file-flock` need a directory. One path cannot be both,
// so whichever store comes first owns it and the other one fails before its mutation: Python's
// `os.makedirs` raises FileExistsError, and this store refuses a directory.
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

import { openReceipts, setReceiptWait } from "./idempotency-database.ts";
import {
  attempt,
  parseReceipt,
  refused,
  settle,
  type IdempotencyBackend,
} from "./idempotency-receipt.ts";
import { busy, deadline, locked, type Deadline } from "./index-store/locks.ts";
import { markLock } from "./slice-router/wrote.ts";

export const BACKEND_ENV = "AO_IDEMPOTENCY_BACKEND";
// As long as file-flock waits. One lock serves every key, held until the mutation ends.
const LOCK_WAIT = { timeout: 20000, min: 5, max: 25 };
/** How far a call got. A stop at any of them wrote nothing, and each needs another next step. */
type Progress = { step: "lock" | "store" | "stored result" | "write" | "deferral" };
const wrote = ({ step }: Progress): boolean => step === "write";

function slotOf(
  db: DatabaseSync,
  path: string,
  name: string,
  reached: Progress,
  limit: Deadline,
  enforce: boolean,
) {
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
      setReceiptWait(db, limit, finished);
      const insert = db.prepare(
        "INSERT OR REPLACE INTO receipts (name, body, finished, written_ms) VALUES (?, ?, ?, ?)",
      );
      if (enforce && !finished && performance.now() >= limit.end)
        throw new Error("receipt reservation deadline");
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
export const sqliteReceipts: IdempotencyBackend = sqliteWithin();
export function sqliteWithin(shared?: Deadline): IdempotencyBackend {
  return (root, key, days, reservation, invoke, options = {}) => {
    // No call is Python's here, so the check ahead of a batch needs nothing from the store.
    markLock();
    if (statSync(root, { throwIfNoEntry: false })?.isDirectory() === true)
      return refused(`unset ${BACKEND_ENV} and retry: ${root} holds receipts Python shares`);
    const name = createHash("sha256").update(key).digest("hex");
    const expiry = Date.now() - days * 86400000;
    const lock = `${root}.lock.sqlite`;
    const reached: Progress = { step: "lock" };
    const limit = shared ?? deadline(LOCK_WAIT);
    const outcome = attempt((state) =>
      locked(lock, limit, () => {
        reached.step = "store";
        let db: DatabaseSync;
        try {
          db = openReceipts(root, limit);
        } catch (error) {
          if (shared && busy(error))
            return refused(
              root +
                " store busy; action: wait for the writer and retry the original command with the same assets and key",
            );
          if (busy(error)) return refused(`retry with the same idempotency key: ${root} is busy`);
          throw error;
        }
        const run = () => {
          if (shared && performance.now() >= limit.end)
            throw new Error("receipt admission deadline");
          reached.step = "store";
          const output = invoke();
          // A handler can swallow a failed reservation and defer: that is the store's failure.
          if (output === undefined && !wrote(reached)) reached.step = "deferral";
          return output;
        };
        try {
          const slot = slotOf(db, root, name, reached, limit, shared !== undefined);
          const settled = settle(slot, expiry, reservation, run, options, state);
          if (settled !== undefined && "result" in settled) sweep(db, expiry);
          return settled;
        } finally {
          db.close();
        }
      }),
    );
    if (outcome !== undefined) return outcome;
    if (shared && performance.now() >= limit.end)
      return refused(
        root +
          " " +
          reached.step +
          " deadline (0 reservations); action: check host load and volume availability, leave locks intact and retry the original command with the same assets and key",
      );
    if (reached.step === "lock")
      return refused(
        `check ${lock} and retry with the same idempotency key: it is busy or unusable`,
      );
    if (reached.step === "stored result")
      return refused(
        "inspect the recorded result and the current gate state, then decide again with a new --idempotency-key: only Python can check whether this stored success still stands, and it cannot use SQLite receipts",
      );
    if (reached.step === "deferral")
      return refused(
        `run this command without --idempotency-key: nothing was written, and only Python runs this form, which cannot use ${root}`,
      );
    return refused(
      `inspect ${root} before retrying the mutation: it is not a usable receipt store`,
    );
  };
}
