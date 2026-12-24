// #617 twin replay T1: the tree of one engine's copy of the config and state folders, the paths a
// call touched, and whether a call left the copy byte for byte as it was. A file keeps the hash of
// the previous snapshot while its ctime stays the same, since every write moves the ctime.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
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
}

/** Every entry under a root, keyed by its path relative to the root with `/` separators. */
export type Tree = ReadonlyMap<string, Entry>;

export const sha256 = (bytes: Uint8Array | string): string =>
  createHash("sha256").update(bytes).digest("hex");

const fileHash = (path: string): string => sha256(readFileSync(path));

function kindOf(stat: BigIntStats): Kind {
  if (stat.isFile()) return "file";
  if (stat.isDirectory()) return "dir";
  return stat.isSymbolicLink() ? "link" : "other";
}

const unchanged = (old: Entry | undefined, stat: BigIntStats): old is Entry =>
  old?.ctime === stat.ctimeNs;

/** The tree under `root`; `previous` lends its hash to each file that did not change since. */
export function snapshot(root: string, previous?: Tree, hash = fileHash): Tree {
  const tree = new Map<string, Entry>();
  const walk = (folder: string): void => {
    for (const name of readdirSync(join(root, folder))) {
      const path = folder === "" ? name : `${folder}/${name}`;
      const full = join(root, path);
      const stat = lstatSync(full, { bigint: true });
      const kind = kindOf(stat);
      const old = previous?.get(path);
      let digest = "";
      if (kind === "file") digest = unchanged(old, stat) ? old.digest : hash(full);
      else if (kind === "link") digest = sha256(readlinkSync(full));
      const mode = Number(stat.mode & 0o7777n);
      tree.set(path, { kind, mode, mtime: stat.mtimeNs, ctime: stat.ctimeNs, digest });
      if (kind === "dir") walk(path);
    }
  };
  walk("");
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
