import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  statfsSync,
  utimesSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import type { Socket } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { cgroupMemory, readText } from "./cgroup.ts";
import { placeScratch } from "./scratch-place.ts";
import { scratchRoot } from "./scratch-root.ts";

// tools/test_scratch.py mirrors this module; keep the file names, variables and limits equal.
const OWNER_LOCK = ".owner.lock.sqlite";
const PRUNE_LOCK = ".prune.lock.sqlite";
const SCRATCH_ROOT_ENV = ["TMPDIR", "TMP", "TEMP", "AO_TEST_TMPDIR"] as const;
const MANAGED_ENV = "AO_SCRATCH_MANAGED_DIR";
export const SCRATCH_ENV_VARS = [...SCRATCH_ROOT_ENV, MANAGED_ENV] as const;
const SHARED_ROOTS = ["/run/agent-test-tmp", "/var/tmp", "/tmp", "/dev/shm"];
const PRUNE_INTERVAL_MS = 60_000;
const UNLOCKED_AGE_MS = 6 * 60 * 60_000;
const ATTEMPTS = 50;
const WATCHER_MS = 10_000;
const SQLITE_BUSY = 5;
// Tests leave read-only folders behind. Only real folders change mode: a file may share its mode
// with a hard link outside the scratch folder, and `find` does not follow symbolic links.
const REMOVE = `PATH="\${PATH:+$PATH:}/usr/bin:/bin"; find "$0" -user "$(id -u)" -type d ! -perm -700 -exec chmod u+rwx {} \\; ; rm -rf -- "$0"`;

export function refuse(path: string, kind: string): never {
  throw Object.assign(new Error(`${path} is not a ${kind} of this user`), { code: "EPERM" });
}

/** Locks without writing a page, so the kernel frees the lock whenever the holder dies. */
export function tryLock(path: string, create = true): DatabaseSync | undefined {
  if (create) {
    try {
      writeFileSync(path, "", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const found = lstatSync(path);
  if (!found.isFile() || found.uid !== process.getuid?.()) refuse(path, "file");
  // SQLite does not lock a file that it can only read. A hard link shares its mode with another file.
  if (found.nlink === 1) chmodSync(path, 0o600);
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
    return db;
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === SQLITE_BUSY) return undefined;
    throw error;
  }
}

/** This user's scratch folder in `root`, unless it is missing, a link or another user's. */
function userFolder(root: string): string | undefined {
  const uid = process.getuid?.();
  const path = join(root, `ao-scratch-${String(uid)}`);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isDirectory() === true && stat.uid === uid ? path : undefined;
}

function createUserFolder(root: string): string {
  const path = join(root, `ao-scratch-${String(process.getuid?.())}`);
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined)
    mkdirSync(path, { recursive: true, mode: 0o700 });
  if (userFolder(root) === undefined)
    throw new Error(`${path} is not a folder of this user; set AO_TEST_TMPDIR to another folder`);
  chmodSync(path, 0o700);
  return path;
}

/** Returns this user's managed `ao-scratch-<uid>` directory under `scratchRoot()`. */
export function defaultScratchRoot(): string {
  return createUserFolder(scratchRoot());
}

function remove(path: string): void {
  spawnSync("/bin/sh", ["-c", REMOVE, path], { stdio: "ignore" });
}

/** Starts a detached shell that removes `path` once this process ends; returns what ends it early. */
function watcher(path: string): () => Promise<void> {
  const shell = spawn("/bin/sh", ["-c", `read -r line; test -d "$0" || exit 0; ${REMOVE}`, path], {
    cwd: "/",
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  const ended = new Promise<void>((done) => {
    shell.once("error", () => done()).once("exit", () => done());
  });
  shell.unref();
  const input = shell.stdin as Socket;
  input.on("error", () => undefined);
  input.unref();
  return async () => {
    // The pipe closes only when the event loop turns. Without this wait, folders that are made in a
    // row would each leave a shell until then. A stopped shell never ends by itself.
    shell.ref();
    input.end();
    const late = setTimeout(() => shell.kill("SIGKILL"), WATCHER_MS);
    await ended;
    clearTimeout(late);
  };
}

function pruneEntry(folder: string, name: string, now: number): void {
  const path = join(folder, name);
  const stat = lstatSync(path);
  const shut =
    stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o700) !== 0o700;
  // The owner lock of a closed folder cannot be read. A folder that stays gets its mode back, and
  // the caller ignores that a removed one is gone.
  if (shut) chmodSync(path, stat.mode | 0o700);
  try {
    removeDead(folder, name, stat, now);
  } finally {
    if (shut) chmodSync(path, stat.mode);
  }
}

function removeDead(folder: string, name: string, stat: Stats, now: number): void {
  const path = join(folder, name);
  const owner = join(path, OWNER_LOCK);
  const locked = stat.isDirectory() && lstatSync(owner, { throwIfNoEntry: false })?.isFile();
  if (locked !== true && now - stat.mtimeMs <= UNLOCKED_AGE_MS) return;
  const lock = locked === true ? tryLock(owner) : undefined;
  if (locked === true && lock === undefined) return;
  try {
    // A creator that still waits for this lock then finds its folder gone and makes another.
    const dead = join(folder, `.dead-${name}`);
    if (!name.startsWith(".dead-")) renameSync(path, dead);
    remove(name.startsWith(".dead-") ? path : dead);
  } finally {
    lock?.close();
  }
}

function pruneRoot(root: string, force: boolean, now: number): void {
  const folder = userFolder(root);
  if (folder === undefined) return;
  const gate = join(folder, PRUNE_LOCK);
  const last = lstatSync(gate, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  if (!force && Math.abs(now - last) < PRUNE_INTERVAL_MS) return;
  const lock = tryLock(gate);
  if (lock === undefined) return;
  try {
    utimesSync(gate, now / 1_000, now / 1_000);
    for (const name of readdirSync(folder)) {
      try {
        pruneEntry(folder, name, now);
      } catch {
        // Its owner removed it first, or its lock file is damaged.
      }
    }
  } finally {
    lock.close();
  }
}

/**
 * Removes the scratch folders of dead processes: those whose owner lock is free, and those without
 * one that are older than 6 h. It touches only this user's own folder in each root, and runs at most
 * once a minute per root unless forced.
 */
export function pruneScratch(roots: readonly string[], force = false, now = Date.now()): void {
  for (const root of new Set(roots)) {
    try {
      pruneRoot(root, force, now);
    } catch {
      // A root that this process cannot read or write must not stop its caller.
    }
  }
}

/** An explicit AO_TEST_TMPDIR also keeps the pruner inside that root. */
export function pruneRoots(root: string): string[] {
  return (process.env["AO_TEST_TMPDIR"] ?? "") === "" ? [root, ...SHARED_ROOTS] : [root];
}

function freeBytes(root: string): number | undefined {
  try {
    accessSync(root, constants.W_OK | constants.X_OK);
    const { bavail, bsize } = statfsSync(root);
    return bavail * bsize;
  } catch {
    return undefined;
  }
}

/** The path without links, also when its last levels do not exist yet, as in Python. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPath(parent), basename(path));
  }
}

/** The root for a new folder on this host. */
export function rootFor(estimatedBytes: number): string {
  return placeScratch(estimatedBytes, {
    env: process.env,
    mounts: readText("/proc/self/mounts"),
    real: realPath,
    free: freeBytes,
    memory: cgroupMemory,
    prune: () => pruneScratch(pruneRoots(scratchRoot()), true),
  });
}

function hasLiveOwner(folder: string): boolean {
  const owner = join(folder, OWNER_LOCK);
  try {
    const stat = lstatSync(owner, { throwIfNoEntry: false });
    if (stat?.isFile() !== true) return false;
    const lock = tryLock(owner, false);
    if (lock === undefined) return true;
    lock.close();
    return false;
  } catch {
    return false;
  }
}

async function openScratchDir(
  prefix: string,
  estimatedBytes: number,
  fixedRoot?: string,
): Promise<{ path: string; owned: boolean; close(): Promise<void> }> {
  const hasFixedRoot = fixedRoot !== undefined && fixedRoot !== "";
  const chosen = hasFixedRoot ? resolve(fixedRoot) : resolve(scratchRoot());
  const managed = process.env[MANAGED_ENV] ?? "";
  const managedDir = managed === "" ? "" : resolve(managed);
  const managedPrefix = managedDir === "/" ? "/" : `${managedDir}/`;
  if (managedDir !== "" && (chosen === managedDir || chosen.startsWith(managedPrefix))) {
    if (!hasLiveOwner(managedDir))
      throw new Error(
        `error: ${managedDir} has no live owner; action: unset ${MANAGED_ENV}, AO_TEST_TMPDIR, TMPDIR, TMP and TEMP, then run again`,
      );
    mkdirSync(chosen, { recursive: true });
    const path = resolve(mkdtempSync(join(chosen, prefix)));
    return { path, owned: false, close: () => Promise.resolve(remove(path)) };
  }
  const root = hasFixedRoot ? chosen : rootFor(estimatedBytes);
  const folder = createUserFolder(root);
  pruneScratch(pruneRoots(root));
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const path = resolve(mkdtempSync(join(folder, prefix)));
    const endWatcher = watcher(path);
    const owner = join(path, OWNER_LOCK);
    let lock: DatabaseSync | undefined;
    const close = async () => {
      try {
        try {
          lock?.close();
        } finally {
          remove(path);
        }
      } finally {
        await endWatcher();
      }
      if (existsSync(path)) throw new Error(`${path} could not be removed; delete it by hand`);
    };
    try {
      lock = tryLock(owner);
    } catch (error) {
      if (existsSync(path)) {
        await close().catch(() => undefined); // The first error matters more.
        throw error;
      }
    }
    if (lock !== undefined && existsSync(owner)) return { path, owned: true, close };
    await close();
  }
  throw new Error(
    `${folder}: another process took ${ATTEMPTS} new folders in a row; set AO_TEST_TMPDIR to another folder`,
  );
}

/**
 * Runs `work` in a private folder that disappears with this process, even after SIGKILL. Export the
 * folder to children as both TMPDIR and AO_SCRATCH_MANAGED_DIR so that they work inside it.
 * `estimatedBytes` is the most that the work will hold at once; it decides between RAM and disk.
 */
export async function withScratchDir<T>(
  prefix: string,
  estimatedBytes: number,
  work: (path: string) => T | Promise<T>,
  options?: { root?: string },
): Promise<T> {
  const scratch = await openScratchDir(prefix, estimatedBytes, options?.root);
  const exported = scratch.owned ? SCRATCH_ENV_VARS : SCRATCH_ROOT_ENV;
  const saved = exported.map((name) => [name, process.env[name]] as const);
  for (const name of exported) process.env[name] = scratch.path;
  const restore = () => {
    for (const [name, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
  };
  let result: T;
  try {
    result = await work(scratch.path);
  } catch (error) {
    restore();
    await scratch.close().catch(() => undefined); // The first error matters more.
    throw error;
  }
  restore();
  await scratch.close();
  return result;
}
