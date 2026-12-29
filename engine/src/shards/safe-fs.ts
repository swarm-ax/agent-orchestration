// Safe file layer for shard storage. Threat model: on the same machine, other local users must not
// redirect or corrupt shard files; processes of the same uid are trusted. Every shard directory is
// verified private (0700, owned by the uid, never a symlink) and every shard file is opened without
// following symlinks or blocking, then checked on its descriptor, never by pathname.
// - `<root>` itself is trusted: it must not be a symlink, nor a group/world-writable directory
//   without the sticky bit, or another user could swap `<root>/shards`.
// - Adapter notes (PR 1b): syncDir() opens with O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC.
//   A real POSIX open may also fail with EACCES, which fails closed; a FIFO opened O_NONBLOCK for
//   reading returns a descriptor, which the fstat() check then refuses.
import type { ShardSettings } from "./settings.ts";

export type FileInfo = {
  readonly kind: "file" | "directory" | "symlink" | "other";
  readonly uid: number;
  readonly mode: number;
  readonly nlink: number;
  readonly dev: number;
  readonly inode: number;
  readonly size: number;
};
/** "missing": ENOENT on a read open. "refused": ELOOP, ENXIO, EISDIR or another non-file open. */
export type Opened = { readonly handle: number } | "missing" | "refused";

/** The injected primitives; the adapter is the only code that touches the OS. Paths use "/". */
export interface ShardFs {
  /** The uid that must own every shard directory and file. */
  readonly uid: number;
  /** lstat: never follows a symlink; undefined when missing. */
  lstat(path: string): FileInfo | undefined;
  /** Create one directory with mode 0700; false when it already exists. */
  mkdir(path: string): boolean;
  /**
   * Open with O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC. "read" is O_RDONLY; "append" is
   * O_RDWR | O_APPEND | O_CREAT with mode 0600. Never throws for the cases `Opened` names.
   */
  open(path: string, intent: "read" | "append"): Opened;
  fstat(handle: number): FileInfo;
  /** pread up to `length` bytes from `start`; shorter only at end of file. */
  read(handle: number, start: number, length: number): Uint8Array;
  /** Append all of `bytes`, in one write call when the OS allows it. */
  write(handle: number, bytes: Uint8Array): void;
  sync(handle: number): void;
  syncDir(path: string): void;
  close(handle: number): void;
  /** Names of child directories, or none when `path` is missing. */
  directories(path: string): string[];
  /** Optional: names of child regular files, or none when `path` is missing. */
  files?(path: string): string[];
  /**
   * Run `critical` holding the exclusive lock DB at `path`, waiting at most `lockTimeoutMs`.
   * `expected` is what withPrivate() verified; after opening the DB, the adapter must throw
   * UnsafeShardPath unless lstat(path) is still that file (same dev and inode, not a symlink).
   */
  lock<T>(path: string, expected: FileInfo, settings: ShardSettings, critical: () => T): T;
  digest(bytes: Uint8Array): string;
}

export class UnsafeShardPath extends Error {}

export function unsafe(path: string, why: string, action: string): UnsafeShardPath {
  return new UnsafeShardPath(`Unsafe shard path ${path}: ${why}; action: ${action}`);
}

export function checkDir(fs: ShardFs, path: string): void {
  const info = fs.lstat(path);
  if (info?.kind !== "directory") throw unsafe(path, "not a directory", `rm ${path}`);
  if (info.uid !== fs.uid) throw unsafe(path, "owned by another user", `rm -r ${path}`);
  if ((info.mode & 0o077) !== 0) throw unsafe(path, "group or other access", `chmod 700 ${path}`);
}

/**
 * Verify each directory from `<root>/shards` down to `dir`, creating missing ones when `create`
 * (`root` must exist). Without `create`, stops at the first missing one and returns false.
 */
export function privateDir(
  fs: ShardFs,
  root: string,
  dir: string,
  durable: boolean,
  create = true,
): boolean {
  const base = `${root}/shards`;
  if (dir !== base && !dir.startsWith(`${base}/`))
    throw new RangeError("Shard directory outside the shards root; action: use shardDir()");
  const parts = [
    "shards",
    ...dir
      .slice(base.length + 1)
      .split("/")
      .filter(Boolean),
  ];
  if (parts.some((part) => part === "." || part === ".."))
    throw unsafe(dir, "dot segment", "use shardDir()");
  let current = root;
  for (const part of parts) {
    const parent = current;
    current = `${parent}/${part}`;
    if (!create && fs.lstat(current) === undefined) return false;
    if (create && fs.mkdir(current) && durable) fs.syncDir(parent);
    checkDir(fs, current);
  }
  return true;
}

/** Open `path` safely, check it on the descriptor, run `use`, and always close it. */
export function withPrivate<T>(
  fs: ShardFs,
  path: string,
  intent: "read" | "append",
  use: (handle: number, info: FileInfo) => T,
  missing: () => T = () => {
    throw unsafe(path, "missing after create", `check ${path}`);
  },
  allowUnlinked = false,
): T {
  const opened = fs.open(path, intent);
  if (opened === "missing") return missing();
  if (opened === "refused") throw unsafe(path, "symlink, FIFO, socket or directory", `rm ${path}`);
  try {
    const info = fs.fstat(opened.handle);
    if (info.kind !== "file" || (allowUnlinked ? info.nlink > 1 : info.nlink !== 1))
      throw unsafe(path, "not a single-link regular file", `rm ${path}`);
    if (info.uid !== fs.uid) throw unsafe(path, "owned by another user", `rm ${path}`);
    if ((info.mode & 0o077) !== 0) throw unsafe(path, "group or other access", `chmod 600 ${path}`);
    return use(opened.handle, info);
  } finally {
    fs.close(opened.handle);
  }
}

/** privateDir() without creating: false when missing or unsafe, so callers can skip it. */
export function verifiedDir(fs: ShardFs, root: string, dir: string): boolean {
  try {
    return privateDir(fs, root, dir, false, false);
  } catch (error) {
    if (error instanceof UnsafeShardPath) return false;
    throw error;
  }
}

/**
 * Refuse unsafe SQLite sidecars of a lock DB; missing ones are fine (one open each, no lstat).
 * nlink 0 is accepted: another writer's SQLite unlinked the sidecar between open and fstat.
 */
export function checkSidecars(fs: ShardFs, lock: string): void {
  for (const suffix of ["-journal", "-shm", "-wal"])
    withPrivate(
      fs,
      `${lock}${suffix}`,
      "read",
      () => undefined,
      () => undefined,
      true,
    );
}
