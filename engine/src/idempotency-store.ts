import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";

import { holdFlock } from "./commands/landing/forge/flock.ts";
import { useFlock } from "./commands/landing/forge/node-locks.ts";
import {
  admitted,
  attempt,
  parseReceipt,
  PythonReceipt,
  refused,
  settle,
  UnreadReceipt,
  type IdempotencyBackend,
  type Receipt,
} from "./idempotency-receipt.ts";
import { BACKEND_ENV, sqliteReceipts } from "./idempotency-sqlite.ts";
import { pythonRegex } from "./parity/regex.ts";
import { readRegularFile } from "./regular-file.ts";

export type { Completion, Revalidate } from "./idempotency-receipt.ts";
export { encode, isDurableFailure } from "./idempotency-receipt.ts";

// Once a keyed landing asked its forge, none of its locks may send it to Python.
useFlock(holdFlock);

const flock = "/usr/bin/flock";
const filename = pythonRegex(String.raw`^[a-f0-9]{64}\.json\Z`);
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lock = (root: string, name: string) => join(root, "lock-" + name.slice(0, 3));

/** A step of the store itself: its `OSError` is the answer in Python too, but for the one `spared`. */
function access<T>(work: () => T, spared = "ENOENT"): T {
  try {
    return work();
  } catch (error) {
    const { errno, code } = error as NodeJS.ErrnoException;
    throw errno === undefined || code === spared ? error : new UnreadReceipt();
  }
}

function locked<T>(path: string, wait: boolean, work: () => T): T | undefined {
  const flags = fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW;
  // Python follows a link here, so the call is its own.
  const fd = access(() => fs.openSync(path, flags, 0o600), "ELOOP");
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
/** `_sweep`: a store it may not clean answers no key and runs nothing, as in Python. */
function sweep(root: string, now: number, expiry: number) {
  const stamp = join(root, ".sweep");
  const written = () => fs.statSync(stamp, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const recent = () => {
    const age = now - access(written);
    return age >= 0 && age < 3600000;
  };
  if (
    recent() ||
    locked(stamp + ".lock", true, () => {
      if (recent()) return false;
      access(() => publish(stamp, ""));
      return true;
    }) !== true
  )
    return;
  for (const name of access(() => fs.readdirSync(root))) {
    if (!filename.test(name)) continue;
    const path = join(root, name);
    try {
      const old = () => access(() => fs.statSync(path)).mtimeMs <= expiry;
      if (old())
        locked(lock(root, name), false, () => {
          // An old result behind a link goes by its name: the link does, never its target.
          if (read(access(() => fs.realpathSync(path)))?.result !== undefined && old())
            access(() => fs.unlinkSync(path));
        });
    } catch (error) {
      // An invalid or concurrently removed sibling cannot authorize a retry.
      if (error instanceof UnreadReceipt) throw error;
    }
  }
}
// The caller supplies the canonical scope, validated retention and Python argument fingerprint.
// Undefined alone permits fallback. Nothing after the mutation may turn a commit into a retry.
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
    expiry = now - days * 86400000;
  let due = true;
  let refusal: Error | undefined;
  // Python cleans first. So does a call that can no longer reach Python; any other cleans when it
  // reserves its key, so that Python finds the store as it was. A refusal lasts, whatever the
  // handler makes of it.
  const clean = () => {
    if (due) {
      due = false;
      try {
        sweep(root, now, expiry);
      } catch (error) {
        refusal = error as Error;
      }
    }
    if (refusal !== undefined) throw refusal;
  };
  const slot = {
    path,
    read: () => read(path),
    written: () => fs.statSync(path).mtimeMs,
    write: (text: string) => {
      clean();
      access(() => publish(path, text));
    },
  };
  return attempt((state) => {
    fs.accessSync(flock, fs.constants.X_OK);
    const info = access(() => fs.lstatSync(root, { throwIfNoEntry: false }));
    if (info?.isFile() === true)
      return refused(`set ${BACKEND_ENV}=sqlite and retry: ${root} is a SQLite receipt store`);
    if (info && !info.isDirectory()) return undefined;
    const seen = admitted(slot, expiry, reservation, options);
    const own = access(() => fs.lstatSync(lock(root, name), { throwIfNoEntry: false }));
    if (seen === undefined || own?.isSymbolicLink() === true) return undefined;
    if (!info)
      try {
        access(() => fs.mkdirSync(root, { mode: 0o700 }));
      } catch (error) {
        if (fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory() !== true) throw error;
      }
    if (seen === "kept" || options.whole === true) clean();
    const outcome = locked(lock(root, name), true, () =>
      settle(slot, expiry, reservation, invoke, options, state),
    );
    if (refusal !== undefined) throw refusal;
    return outcome;
  });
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
