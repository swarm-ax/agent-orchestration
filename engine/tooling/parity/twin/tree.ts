// #617 twin replay T1: the tree of one engine's copy of the config and state folders, the paths a
// call touched, and whether a call left the copy byte for byte as it was. A file keeps the hash of
// the previous snapshot while its ctime stays the same, since every write moves the ctime, unless
// that ctime was under a second old when taken: a coarse clock can give a later write the same one.
// The root is in the tree as `.`.
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readdirSync, readlinkSync, readSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { join } from "node:path";

type Kind = "file" | "dir" | "link" | "other";

export interface Entry {
  readonly kind: Kind;
  /** The permission bits. */
  readonly mode: number;
  readonly mtime: bigint;
  readonly ctime: bigint;
  /** The SHA-256 of a file's bytes or of a link's target; empty for a folder or anything else. */
  readonly digest: string;
  /** The ctime was under `FRESH_MS` old when the snapshot began, so the digest is not lent. */
  readonly fresh: boolean;
}

/** The root (`.`) and every entry under it, keyed by its path relative to the root with `/`. */
export type Tree = ReadonlyMap<string, Entry>;

export const sha256 = (bytes: Uint8Array | string): string =>
  createHash("sha256").update(bytes).digest("hex");

const CAP = 256 * 2 ** 20; // The most bytes of one file read, about half of V8's longest string.
export const OVER = "over the cap"; // The digest of a file over `CAP`, whose bytes are never read.
/** A file's bytes, or none over `CAP`: one byte more than it held is read, to tell it grew. */
export function capped(path: string): Buffer | undefined {
  const size = lstatSync(path).size;
  if (size > CAP) return undefined;
  const [fd, bytes] = [openSync(path, "r"), Buffer.alloc(size + 1)];
  try {
    return readSync(fd, bytes, 0, size + 1, 0) > size ? undefined : bytes.subarray(0, size);
  } finally {
    closeSync(fd);
  }
}
const hashOf = (bytes: Buffer | undefined): string => (bytes === undefined ? OVER : sha256(bytes));
const fileHash = (path: string): string => hashOf(capped(path));
const FRESH_MS = 1000;

function kindOf(stat: BigIntStats): Kind {
  if (stat.isFile()) return "file";
  if (stat.isDirectory()) return "dir";
  return stat.isSymbolicLink() ? "link" : "other";
}

const unchanged = (old: Entry | undefined, stat: BigIntStats): old is Entry =>
  old?.fresh === false && old.ctime === stat.ctimeNs;

/** The tree under `root` at `now` (ms); `previous` lends its hash to each file that kept its ctime. */
export function snapshot(root: string, previous?: Tree, hash = fileHash, now = Date.now()): Tree {
  const tree = new Map<string, Entry>();
  const recent = BigInt(now - FRESH_MS) * 1_000_000n;
  const add = (path: string): void => {
    const full = join(root, path);
    const stat = lstatSync(full, { bigint: true });
    const kind = kindOf(stat);
    const old = previous?.get(path);
    let digest = "";
    if (kind === "file") digest = unchanged(old, stat) ? old.digest : hash(full);
    else if (kind === "link") digest = sha256(readlinkSync(full));
    const mode = Number(stat.mode & 0o7777n);
    const fresh = stat.ctimeNs >= recent;
    tree.set(path, { kind, mode, mtime: stat.mtimeNs, ctime: stat.ctimeNs, digest, fresh });
    if (kind === "dir")
      for (const name of readdirSync(full)) add(path === "." ? name : `${path}/${name}`);
  };
  add(".");
  return tree;
}

const sameBytes = (left: Entry, right: Entry): boolean =>
  left.kind === right.kind && left.mode === right.mode && left.digest === right.digest;

/** The paths a call added, removed or changed. A folder counts only when added, removed or re-moded. */
export function touched(before: Tree, after: Tree): string[] {
  const paths = new Set([...before.keys(), ...after.keys()]);
  return [...paths]
    .filter((path) => {
      const old = before.get(path);
      const now = after.get(path);
      if (old === undefined || now === undefined || !sameBytes(old, now)) return true;
      return now.kind !== "dir" && now.mtime !== old.mtime;
    })
    .sort();
}

/** Whether every entry kept its bytes, mode and modification time: the call wrote nothing. */
export function same(before: Tree, after: Tree): boolean {
  if (before.size !== after.size) return false;
  for (const [path, old] of before) {
    const now = after.get(path);
    if (now === undefined || !sameBytes(old, now) || now.mtime !== old.mtime) return false;
  }
  return true;
}
