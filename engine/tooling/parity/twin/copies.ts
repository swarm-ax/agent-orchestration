// #617 twin replay T2: the private work folder with one copy of the real config and state folders
// per engine, and a third created lazily only when a call diverges for Python's second run.
// Python's copy comes from the real folders and the others from Python's copy (hardlinking
// immutable `*.archive-*.jsonl` files on the same filesystem), so all start equal even while other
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

export interface ArchiveStamp {
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly nlink: bigint;
}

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
  /** Relative paths under `python.root` hardlinked into `engine.root`. */
  readonly sharedArchives: Set<string>;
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

/** Copies `from` to `to`, hardlinking immutable archive files (falling back to `cp -a` across
 *  filesystems or for directories containing non-UTF-8 filenames). Records hardlinked paths in
 *  `shared` relative to `base`. */
function copyWithArchiveLinks(from: string, to: string, shared: Set<string>, base = ""): void {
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
      const rel = base === "" ? name : `${base}/${name}`;
      copyWithArchiveLinks(join(from, name), join(to, name), shared, rel);
    }
    chmodSync(to, stat.mode & 0o7777);
    spawnSync("touch", ["-r", from, "--", to], { stdio: "ignore" });
    return;
  }
  if (stat.isFile() && ARCHIVE_FILE.test(basename(from))) {
    try {
      linkSync(from, to);
      shared.add(base);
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
    sizeOf(real.config, true) + sizeOf(real.config, false) + 2 * sizeOf(real.state, true);
  checkBudget(estimate, scratch);
}

/** Captures `(ino, size, mtimeNs, ctimeNs, nlink)` for every hardlinked archive file under
 *  `work.python.root`. */
export function archiveStamps(work: Workdir): Map<string, ArchiveStamp> {
  const stamps = new Map<string, ArchiveStamp>();
  for (const rel of work.sharedArchives) {
    const stat = lstatSync(join(work.python.root, rel), { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) continue;
    stamps.set(rel, {
      ino: stat.ino,
      size: stat.size,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
      nlink: stat.nlink,
    });
  }
  return stamps;
}

/** Returns hardlinked archive paths mutated in place (same inode, changed size/mtimeNs, or
 *  changed ctimeNs with unchanged nlink) between `before` and `after`. If either `python` or
 *  `engine` replaced or removed its link, the path is deleted from `work.sharedArchives` so future
 *  writes onto independent inodes are not misreported as shared mutations. */
export function changedSharedArchives(
  work: Workdir,
  before: ReadonlyMap<string, ArchiveStamp>,
  after: ReadonlyMap<string, ArchiveStamp>,
): string[] {
  const changed: string[] = [];
  for (const [rel, prev] of before) {
    const next = after.get(rel);
    const eng = lstatSync(join(work.engine.root, rel), { bigint: true, throwIfNoEntry: false });
    if (next === undefined || next.ino !== prev.ino || eng === undefined || eng.ino !== prev.ino) {
      work.sharedArchives.delete(rel);
      continue;
    }
    if (
      next.size !== prev.size ||
      next.mtimeNs !== prev.mtimeNs ||
      (next.ctimeNs !== prev.ctimeNs && next.nlink === prev.nlink)
    ) {
      changed.push(rel);
    }
  }
  return changed;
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
  const sharedArchives = new Set<string>();
  try {
    ownerLock = tryLock(join(root, OWNER_LOCK));
    const [python, engine, again] = [side("python"), side("engine"), side("again", false)];
    mkdirSync(python.root);
    copied(real.config, join(python.root, "config"));
    copied(real.state, join(python.root, "state"));
    mkdirSync(engine.root);
    copyWithArchiveLinks(
      join(python.root, "config"),
      join(engine.root, "config"),
      sharedArchives,
      "config",
    );
    copied(join(python.root, "state"), join(engine.root, "state"));
    return { root, python, engine, again, watcher: watching, ownerLock, sharedArchives };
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
  const estimate =
    uniqueInodeBytes([work.python.root, work.engine.root]) +
    uniqueInodeBytes([fromConfig, fromState]);
  checkBudget(estimate, dirname(work.root));
  mkdirSync(work.again.tmp, { recursive: true });
  mkdirSync(work.again.root);
  copied(fromConfig, join(work.again.root, "config"));
  copied(fromState, join(work.again.root, "state"));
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
