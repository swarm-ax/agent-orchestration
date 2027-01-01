import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";

import {
  admission,
  flock,
  receiptLock,
  receiptName,
  sweptRecently,
} from "./idempotency-admission.ts";
import { DurableError } from "./idempotency-durable.ts";
import { isCommonStorePresent } from "./idempotency-migrate.ts";
import {
  attempt,
  parseReceipt,
  PythonReceipt,
  refused,
  settle,
  standing,
  UNREAD,
  UnreadReceipt,
  type Completion,
  type IdempotencyBackend,
  type Outcome,
  type Receipt,
} from "./idempotency-receipt.ts";
import { BACKEND_ENV, sqliteReceipts } from "./idempotency-sqlite.ts";
import { readRegularFile } from "./regular-file.ts";

/** @public */
export { isDurableFailure } from "./idempotency-receipt.ts";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Another process held the lock for the whole wait. */
class Busy extends Error {}

function locked<T>(path: string, wait: boolean, work: () => T): T | undefined {
  for (;;) {
    const fd = fs.openSync(
      path,
      fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW,
      0o600,
    );
    try {
      // flock(1) locks the inherited open file description. Node retains it until close or death.
      const acquired = spawnSync(flock, ["-x", ...(wait ? ["-w", "20"] : ["-n"]), "3"], {
        stdio: ["ignore", "ignore", "pipe", fd],
        env: {},
        timeout: 22000,
      });
      if (acquired.status === 1) {
        if (wait) throw new Busy();
        return undefined;
      }
      const current = fs.lstatSync(path, { throwIfNoEntry: false });
      const held = fs.fstatSync(fd);
      if (acquired.status !== 0 || !held.isFile()) throw Error("receipt lock unavailable");
      // Like Python, lock again when the file was replaced while this process waited.
      if (current && held.ino === current.ino && held.dev === current.dev) return work();
    } finally {
      fs.closeSync(fd);
    }
  }
}
function publish(path: string, text: string) {
  const temp = path + "." + randomUUID();
  try {
    fs.writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, path);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}
function read(path: string): Receipt | undefined {
  let bytes: Buffer;
  try {
    const info = fs.lstatSync(path, { throwIfNoEntry: false });
    if (info && !info.isFile() && !info.isDirectory()) throw new PythonReceipt();
    bytes = readRegularFile(path);
  } catch (error) {
    if (error instanceof PythonReceipt) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new UnreadReceipt();
  }
  return parseReceipt(decoder.decode(bytes));
}
/** Deletes an expired result unless another process holds its lock. */
function prune(root: string, name: string, expiry: number): void {
  const path = join(root, name);
  const expired = () =>
    (fs.statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) <= expiry;
  if (!expired()) return;
  locked(receiptLock(root, name), false, () => {
    let receipt: Receipt | undefined;
    try {
      receipt = read(path);
    } catch (error) {
      if (error instanceof UnreadReceipt) throw error;
      return; // An invalid sibling cannot authorize a retry, and stays.
    }
    if (receipt?.result !== undefined && expired()) fs.rmSync(path, { force: true });
  });
}

/** `_sweep`: the mark under its own lock, then each expired result. What stops Python stops it. */
function sweep(root: string, expiry: number): void {
  // The handler was asked since the call began, so another sweep may have run meanwhile.
  const now = Date.now();
  const stamp = join(root, ".sweep");
  if (sweptRecently(stamp, now)) return;
  const due = locked(stamp + ".lock", true, () => {
    if (sweptRecently(stamp, now)) return false;
    publish(stamp, "");
    return true;
  });
  if (due !== true) return;
  for (const name of fs.readdirSync(root)) if (receiptName.test(name)) prune(root, name, expiry);
}

/** The refusal for a store that failed once this call had changed it: Python may not take over. */
const failed = (error: unknown) => refused(error instanceof Busy ? BUSY : UNREAD);
const BUSY = "wait for the process that holds this idempotency key and retry the same command";
const CHANGED = "retry the same command: the receipt for this key changed while it waited";
const STOPPED =
  "check that the files this command writes are free and writable, and retry the same command: nothing ran";
/** Waits, in milliseconds, before a handler that stopped ahead of its first write runs again. */
const PAUSES = [50, 100, 200, 400, 800];
/** A handler that waited this long for its own locks has had its turn. */
const PATIENCE = 5000;

// The caller supplies the canonical scope, validated retention and Python argument fingerprint.
// Undefined alone permits fallback, and only while this call has changed nothing in the store.
/** @public */
export const fileFlock: IdempotencyBackend = (
  root,
  key,
  days,
  reservation,
  invoke,
  options = {},
) => {
  const name = createHash("sha256").update(key).digest("hex");
  const path = join(root, name + ".json");
  const own = receiptLock(root, name);
  const now = Date.now(),
    expiry = now - days * 86400000;
  const { admit, beside } = options;
  /** `sweeps`: nothing is left to Python from here, and the store is cleaned first. */
  const turn: { sweeps: boolean; ran: boolean; fault?: unknown } = { sweeps: false, ran: false };
  const slot = {
    path,
    read: () => read(path),
    written: () => fs.statSync(path).mtimeMs,
    write: (text: string) => {
      try {
        publish(path, text);
      } catch (error) {
        turn.fault = error;
        throw error;
      }
    },
  };
  const use = (run: () => Completion | undefined, cleaned: boolean) =>
    attempt((state) => {
      try {
        return locked(own, true, () => settle(slot, expiry, reservation, run, options, state));
      } catch (error) {
        if (!cleaned || state.published || error instanceof DurableError) throw error;
        return failed(error);
      }
    });
  /** Cleans before the answer leaves. The answer changed nothing, so a fault replaces it. */
  const clean = (outcome: Outcome): Outcome => {
    try {
      sweep(root, expiry);
      return outcome;
    } catch (error) {
      return failed(error);
    }
  };
  const stored = attempt(() => {
    fs.accessSync(flock, fs.constants.X_OK);
    const stands = () => standing(slot, expiry, reservation.fingerprint);
    const way = admission(root, name, now, expiry, beside, stands);
    if (way !== "run") return way === "refuse" ? refused(UNREAD) : undefined;
    const receipt = fs.lstatSync(path, { throwIfNoEntry: false });
    // A first run that is Python's is known before the store changes.
    const first = () => {
      turn.sweeps = admit?.() ?? true;
      return undefined;
    };
    const kind = receipt ? stands() : "rerun";
    if (kind === "rerun") return first();
    if (kind === "settled" || !options.revalidate) {
      turn.sweeps = true;
      return undefined;
    }
    // The check of a result may still leave it to Python, so it comes before the cleaning, and it may
    // not create the lock file.
    if (!fs.existsSync(own)) return undefined;
    const again = { needed: false };
    const answer = use(() => {
      again.needed = true;
      return undefined;
    }, false);
    if (again.needed) return first();
    return answer && clean(answer);
  });
  if (!turn.sweeps) return stored;
  try {
    fs.mkdirSync(root, { mode: 0o700, recursive: true });
    sweep(root, expiry);
  } catch (error) {
    return failed(error);
  }
  // A handler leaves a call to Python when another command moves its files. Nothing was reserved, so
  // it runs again here instead.
  const run = () => {
    turn.ran = true;
    return invoke();
  };
  const since = performance.now();
  for (const pause of [...PAUSES, 0]) {
    const outcome = use(run, true);
    if (outcome) return outcome;
    if (turn.fault !== undefined) return failed(turn.fault);
    if (!turn.ran) return refused(CHANGED);
    if (performance.now() - since > PATIENCE) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause);
  }
  return refused(STOPPED);
};

/**
 * The receipt store `AO_IDEMPOTENCY_BACKEND` names. Python writes only `file-flock`, the default.
 * rpc-idempotency.ts still calls `fileFlock`, so the setting takes effect once it calls this.
 * @public
 */
export function receiptBackend(env: NodeJS.ProcessEnv): IdempotencyBackend {
  const name = env[BACKEND_ENV] ?? "file-flock";
  if (name === "file-flock") return fileFlock;
  if (name === "sqlite") return sqliteReceipts;
  return () => refused(`set ${BACKEND_ENV} to file-flock or sqlite, or unset it, and retry`);
}

export function selectReceiptBackend(env: NodeJS.ProcessEnv, root: string): IdempotencyBackend {
  if (env[BACKEND_ENV] !== undefined) return receiptBackend(env);
  return isCommonStorePresent(root) ? sqliteReceipts : fileFlock;
}
