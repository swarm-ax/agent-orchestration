// #617 twin replay T2: the private work folder with one copy of the real config and state folders
// per engine, and a third created lazily only when a call diverges for Python's second run.
// Python's copy comes from the real folders and the others from Python's copy (hardlinking
// immutable archive files read-only on the same filesystem), so all start equal even while other
// writers change the real ones. After each call a resync makes the other copies match Python's on
// the paths any side touched (removing before copying so hardlinks are never mutated in place).
// A watcher outside the replay removes the work folder once the replay's end of a pipe closes, and
// `.owner.lock.sqlite` lets the scratch pruner detect dead folders even if the watcher is killed.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
} from "node:fs";
import type { Socket } from "node:net";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { cgroupMemory, readText } from "../../cgroup.ts";
import { tryLock } from "../../scratch-dir.ts";
import { placeScratch } from "../../scratch-place.ts";
import type { Copy, Real } from "./box.ts";

export interface Workdir {
  readonly root: string;
  readonly python: Copy;
  readonly engine: Copy;
  /** The copy Python runs a diverged call on again; created lazily via `ensureAgain`. */
  readonly again: Copy;
  /** This process's end of the watcher's stdin. */
  readonly watcher: Socket;
  /** Kernel-released owner lock for dead-folder pruning. */
  readonly ownerLock: DatabaseSync | undefined;
}

const ARCHIVE_FILE = /\.archive-(?:\d+|.*\.jsonl)$/u;
const OWNER_LOCK = ".owner.lock.sqlite";
const SLASH = Buffer.from("/");

/** Removes the folder `$0` once stdin closes, unless it reads `keep` first. */
const WATCH = 'read -r line; [ "$line" = keep ] || rm -rf -- "$0"';

/** A detached shell that runs `WATCH` on `root`, its stdin held only by this process. */
function watcher(root: string): Socket {
  const shell = spawn("/bin/sh", ["-c", WATCH, root], {
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  shell.on("error", () => undefined);
  shell.unref();
  // spawn gives a pid only once the shell runs, in its own session, so a signal to this process's
  // group never reaches it.
  if (shell.pid === undefined) throw new Error("the twin replay could not start its watcher");
  const end = shell.stdin as Socket;
  end.on("error", () => undefined);
  return end;
}

/** `cp -a from to`: bytes, modes, times and links as they are. */
function copied(from: string, to: string): void {
  const done = spawnSync("cp", ["-a", "--", from, to], { stdio: "ignore" });
  if (done.status !== 0) throw new Error("the twin replay could not copy a folder");
}

const hasNonUtf8 = (entries: readonly Buffer[]): boolean =>
  entries.some((raw) => !Buffer.from(raw.toString("utf8"), "utf8").equals(raw));

/** Copies `from` to `to`, hardlinking immutable archive files read-only inside the twin workdir
 *  (falling back to `cp -a` across filesystems or for directories containing non-UTF-8 names). */
function copyWithArchiveLinks(from: string, to: string): void {
  const stat = lstatSync(from);
  if (stat.isDirectory()) {
    const entries = readdirSync(from, { encoding: "buffer" });
    if (hasNonUtf8(entries)) {
      copied(from, to);
      return;
    }
    mkdirSync(to, { mode: 0o700 });
    for (const raw of entries) {
      const name = raw.toString("utf8");
      copyWithArchiveLinks(join(from, name), join(to, name));
    }
    chmodSync(to, stat.mode & 0o7777);
    spawnSync("touch", ["-r", from, "--", to], { stdio: "ignore" });
    return;
  }
  if (stat.isFile() && ARCHIVE_FILE.test(basename(from))) {
    try {
      linkSync(from, to);
      chmodSync(to, stat.mode & ~0o222);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    }
  }
  copied(from, to);
}

/** Sums bytes of unique regular-file inodes (`dev:ino`) across `roots` using raw Buffer paths. */
function uniqueInodeBytes(roots: readonly string[]): number {
  const seen = new Set<string>();
  let total = 0;
  const walk = (path: Buffer): void => {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined || stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path, { encoding: "buffer" })) {
        walk(Buffer.concat([path, SLASH, entry]));
      }
      return;
    }
    if (!stat.isFile()) return;
    const key = `${stat.dev}:${stat.ino}`;
    if (seen.has(key)) return;
    seen.add(key);
    total += Number(stat.size);
  };
  for (const root of roots) walk(Buffer.from(root));
  return total;
}

/** Sums regular file bytes using raw Buffer paths so non-UTF-8 names are always counted. When a
 *  directory contains a non-UTF-8 entry (triggering the `cp -a` fallback), archives inside it are
 *  counted at full size rather than discounted as hardlinked. */
function treeBytes(root: Buffer, name: Buffer, countArchives: boolean): number {
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink()) return 0;
  if (stat.isDirectory()) {
    const entries = readdirSync(root, { encoding: "buffer" });
    const count = countArchives || hasNonUtf8(entries);
    let total = 0;
    for (const entry of entries) {
      total += treeBytes(Buffer.concat([root, SLASH, entry]), entry, count);
    }
    return total;
  }
  if (!stat.isFile()) return 0;
  if (!countArchives && ARCHIVE_FILE.test(name.toString("latin1"))) return 0;
  return stat.size;
}

const sizeOf = (path: string, countArchives: boolean): number => {
  const raw = Buffer.from(path);
  return treeBytes(raw, Buffer.from(basename(path)), countArchives);
};

/** Enforces `AO_SCRATCH_MAX_BYTES` (and the 2 GiB RAM cap) for `estimate` bytes under `scratch`. */
function checkBudget(estimate: number, scratch: string): void {
  if (estimate === 0) return;
  placeScratch(estimate, {
    env: { ...process.env, AO_TEST_TMPDIR: scratch },
    mounts: readText("/proc/self/mounts"),
    real: (path) => path,
    free: () => undefined,
    memory: cgroupMemory,
    prune: () => undefined,
  });
}

/** Enforces `AO_SCRATCH_MAX_BYTES` (and the 2 GiB RAM cap) before copying real folders. */
function checkScratchBudget(real: Real, scratch: string): void {
  const estimate =
    sizeOf(real.config, true) +
    sizeOf(real.config, false) +
    2 * sizeOf(real.state, true) +
    (real.work !== undefined ? 2 * sizeOf(real.work, true) : 0);
  checkBudget(estimate, scratch);
}

/** A new work folder under `scratch`, readable only by its owner, with `python` and `engine`
 *  copies made (and `again` deferred until `ensureAgain`); a copy that fails takes the folder with
 *  it. */
export function workdir(real: Real, scratch: string): Workdir {
  if (!existsSync(real.config) || !existsSync(real.state))
    throw new Error("the real config and state folders must exist");
  checkScratchBudget(real, scratch);
  const root = join(scratch, `ao-twin-${randomBytes(16).toString("hex")}`);
  const watching = watcher(root);
  try {
    mkdirSync(root, { mode: 0o700 });
  } catch {
    // The name may be another folder's: the watcher must leave it.
    watching.end("keep\n");
    throw new Error("the twin replay could not make its work folder");
  }
  const side = (name: string, create = true): Copy => {
    if (create) mkdirSync(join(root, `${name}.tmp`));
    return { root: join(root, name), tmp: join(root, `${name}.tmp`) };
  };
  let ownerLock: DatabaseSync | undefined;
  try {
    ownerLock = tryLock(join(root, OWNER_LOCK));
    const [python, engine, again] = [side("python"), side("engine"), side("again", false)];
    mkdirSync(python.root);
    copied(real.config, join(python.root, "config"));
    copied(real.state, join(python.root, "state"));
    if (real.work !== undefined) copied(real.work, join(python.root, "work"));
    mkdirSync(engine.root);
    copyWithArchiveLinks(join(python.root, "config"), join(engine.root, "config"));
    copied(join(python.root, "state"), join(engine.root, "state"));
    if (real.work !== undefined) copied(join(python.root, "work"), join(engine.root, "work"));
    return { root, python, engine, again, watcher: watching, ownerLock };
  } catch (error) {
    ownerLock?.close();
    rmSync(root, { recursive: true, force: true });
    watching.end();
    throw error;
  }
}

/** Materializes `work.again` lazily from `source` (defaults to `work.python.root`), re-checking
 *  `AO_SCRATCH_MAX_BYTES` against unique inodes and copying independently so later Python writes
 *  can never mutate `again`. */
export function ensureAgain(work: Workdir, source = work.python.root): Copy {
  if (existsSync(work.again.root)) return work.again;
  const fromConfig = join(source, "config");
  const fromState = join(source, "state");
  const fromWork = join(source, "work");
  const hasWork = existsSync(fromWork);
  const estimate =
    uniqueInodeBytes([work.python.root, work.engine.root]) +
    uniqueInodeBytes([fromConfig, fromState, ...(hasWork ? [fromWork] : [])]);
  checkBudget(estimate, dirname(work.root));
  mkdirSync(work.again.tmp, { recursive: true });
  mkdirSync(work.again.root);
  copied(fromConfig, join(work.again.root, "config"));
  copied(fromState, join(work.again.root, "state"));
  if (hasWork) copied(fromWork, join(work.again.root, "work"));
  return work.again;
}

export function removeWorkdir(work: Workdir): void {
  try {
    work.ownerLock?.close();
    rmSync(work.root, { recursive: true, force: true });
  } finally {
    work.watcher.end();
  }
}

const present = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** Whether a folder on the way from `root` to `path` is a link or no folder: `path` is not in `root`. */
function throughLink(root: string, path: string): boolean {
  const parts = path.split("/").slice(0, -1);
  return parts.some((_, at) => {
    const stat = lstatSync(join(root, ...parts.slice(0, at + 1)), { throwIfNoEntry: false });
    return stat !== undefined && !stat.isDirectory();
  });
}

/** Makes each of `paths` (relative to the copies' roots) under `to` what it is under `from`. A
 *  folder comes before what it holds, so a new folder is there before its files are copied. A path
 *  behind a link on either side is left alone: the link itself was resynced first. */
export function resync(from: string, to: string, paths: readonly string[]): void {
  for (const path of [...paths].sort()) {
    if (throughLink(from, path) || throughLink(to, path)) continue;
    rmSync(join(to, path), { recursive: true, force: true });
    if (present(join(from, path))) copied(join(from, path), join(to, path));
  }
}
