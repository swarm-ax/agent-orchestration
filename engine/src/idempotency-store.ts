import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { dirname, join } from "node:path";

import {
  attempt,
  inForce,
  parseReceipt,
  PythonReceipt,
  refused,
  settle,
  unreadable,
  UnreadReceipt,
  type IdempotencyBackend,
  type Receipt,
} from "./idempotency-receipt.ts";
import { BACKEND_ENV, sqliteReceipts } from "./idempotency-sqlite.ts";
import { pythonRegex } from "./parity/regex.ts";
import { readRegularFile } from "./regular-file.ts";
import { beforeEffects, markLock, noteEffect } from "./slice-router/wrote.ts";

export type { Completion, Revalidate } from "./idempotency-receipt.ts";
export { usableWriteLock } from "./commands/ledger/store.ts";
export { encode, isDurableFailure } from "./idempotency-receipt.ts";

const flock = "/usr/bin/flock";
const filename = pythonRegex(String.raw`^[a-f0-9]{64}\.json\Z`);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lock = (root: string, name: string) => join(root, "lock-" + name.slice(0, 3));

function locked<T>(path: string, wait: boolean, work: () => T): T | undefined {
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
    if (!wait && acquired.status === 1) return undefined;
    const current = fs.lstatSync(path),
      held = fs.fstatSync(fd);
    if (
      acquired.status !== 0 ||
      !held.isFile() ||
      held.ino !== current.ino ||
      held.dev !== current.dev
    )
      throw Error("receipt lock unavailable");
    return work();
  } finally {
    fs.closeSync(fd);
  }
}
function publish(path: string, text: string) {
  // Not `randomUUID`: the rows take their ids from it, in the order Python does.
  const temp = path + "." + randomBytes(16).toString("hex");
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
function sweep(root: string, now: number, expiry: number) {
  const stamp = join(root, ".sweep");
  const recent = () => {
    const age = now - (fs.statSync(stamp, { throwIfNoEntry: false })?.mtimeMs ?? 0);
    return age >= 0 && age < 3600000;
  };
  if (
    recent() ||
    locked(stamp + ".lock", true, () => {
      if (recent()) return false;
      publish(stamp, "");
      return true;
    }) !== true
  )
    return;
  for (const name of fs.readdirSync(root)) {
    if (!filename.test(name)) continue;
    const path = join(root, name);
    try {
      if (fs.statSync(path).mtimeMs <= expiry)
        locked(lock(root, name), false, () => {
          if (read(path)?.result !== undefined && fs.statSync(path).mtimeMs <= expiry)
            fs.unlinkSync(path);
        });
    } catch {
      continue;
    } // An invalid or concurrently removed sibling cannot authorize a retry.
  }
}
const receiptSlot = (path: string, write: (text: string) => void) => ({
  path,
  read: () => read(path),
  written: () => fs.statSync(path).mtimeMs,
  write,
});
const expiryOf = (now: number, days: number): number => now - days * 86400000;

/** Whether a receipt in force can be judged here, or `admit` accepts a key that has none. */
function admitted(slot: ReturnType<typeof receiptSlot>, expiry: number, admit: () => boolean) {
  try {
    const found = slot.read();
    return (found !== undefined && inForce(found, slot, expiry)) || admit();
  } catch (error) {
    return unreadable(error) !== undefined;
  }
}

/**
 * Whether `fileFlock` would answer this key: `false` when it would defer. It judges the store and
 * the receipt by the rules used under the lock, and stops `invoke` ahead of its first effect.
 */
export function fileFlockAnswers(
  root: string,
  key: string,
  days: number,
  reservation: Parameters<IdempotencyBackend>[3],
  invoke: Parameters<IdempotencyBackend>[4],
): boolean {
  const { W_OK, X_OK, R_OK } = fs.constants;
  const name = createHash("sha256").update(key).digest("hex");
  try {
    fs.accessSync(flock, X_OK);
    const store = fs.lstatSync(root, { throwIfNoEntry: false });
    if (store?.isFile() === true) return true;
    if (store?.isDirectory() === false) return false;
    const creatable = () => fs.accessSync(store ? root : dirname(root), W_OK | X_OK);
    const held = fs.lstatSync(lock(root, name), { throwIfNoEntry: false });
    if (held === undefined) creatable();
    else if (held.isFile()) fs.accessSync(lock(root, name), R_OK | W_OK);
    else return false;
    const slot = receiptSlot(join(root, name + ".json"), markLock);
    const expiry = expiryOf(Date.now(), days);
    // `null` is a defer. `undefined` is a run that got as far as its first write or lock.
    const seen = beforeEffects(
      () => settle(slot, expiry, reservation, invoke, {}, { published: false }) ?? null,
    );
    if (seen === undefined) creatable();
    return seen !== null;
  } catch {
    return false;
  }
}

// The caller supplies the canonical scope, validated retention and Python argument fingerprint.
// Undefined alone permits fallback. Never let a cleanup error turn a commit into a retry.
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
  const now = Date.now(),
    expiry = expiryOf(now, days);
  const { admit } = options;
  const outcome = attempt((state) => {
    fs.accessSync(flock, fs.constants.X_OK);
    const slot = receiptSlot(path, (text) => {
      publish(path, text);
      noteEffect();
    });
    if (admit && !admitted(slot, expiry, admit)) return;
    if (!fs.lstatSync(root, { throwIfNoEntry: false })) {
      try {
        fs.mkdirSync(root, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const info = fs.lstatSync(root);
    if (info.isFile())
      return refused(`set ${BACKEND_ENV}=sqlite and retry: ${root} is a SQLite receipt store`);
    if (!info.isDirectory()) return undefined;
    return locked(lock(root, name), true, () =>
      settle(slot, expiry, reservation, invoke, options, state),
    );
  });
  if (outcome && "result" in outcome) {
    try {
      sweep(root, now, expiry);
    } catch {
      // Cleanup is opportunistic and runs only after releasing the key.
    }
  }
  return outcome;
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
