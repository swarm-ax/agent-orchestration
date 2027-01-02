// Reads of one open ledger descriptor: its stamp, its hashed prefix, symlink path pinning and tail rows.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";

import { suffixesOf } from "../ledger/reader.ts";
import {
  captureLedgerRevision,
  DEFAULT_TAIL_MAX_BYTES,
  parseDeltaRows,
  sameStamp,
  type LedgerRevision as Rev,
  type SegmentStamp as Stamp,
  type TailInvalidates as Inv,
} from "./tail-guard.ts";

const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = fs.constants;
const MAX_SYMLINK_HOPS = 40;
const RACY_NS = 2_000_000_000n;
export const CHUNK = 64 * 1024;
export const BIG: { readonly bigint: true } = { bigint: true };
export const nowNs = (): bigint => BigInt(Date.now()) * 1_000_000n;
export const isRacy = (st: Stamp, now: bigint): boolean =>
  now - (BigInt(st[3]) > BigInt(st[4]) ? BigInt(st[3]) : BigInt(st[4])) <= RACY_NS;

type LinkHop = readonly [path: string, stamp: Stamp, target: string];
export type ArchiveAnchor = string | Buffer;
export type LedgerLoc = readonly [
  abs: string,
  dir: string,
  real: string,
  hops: readonly LinkHop[] | null,
];
export const stampOf = (s: fs.BigIntStats): Stamp => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs];
export const sameInode = (a: Stamp, b: Stamp): boolean =>
  sameStamp(b, b) && BigInt(a[0]) === BigInt(b[0]) && BigInt(a[1]) === BigInt(b[1]);
/** Appending is the only write a ledger takes, so its file keeps its inode and never shrinks. */
export const sameOrGrown = (was: Stamp | null, now: Stamp | null): boolean =>
  was === null || now === null
    ? was === now
    : sameStamp(was, now) || (sameInode(was, now) && BigInt(now[2]) > BigInt(was[2]));

const isForbiddenSuffix = (s: string): boolean =>
  s.startsWith(".rollup") || s === ".order" || s === ".usage.jsonl";

function hasForbiddenName(real: string): boolean {
  const name = basename(real);
  for (let i = name.indexOf("."); i >= 0; i = name.indexOf(".", i + 1)) {
    if (isForbiddenSuffix(name.slice(i))) return true;
  }
  return false;
}

export function statOpt(path: string, follow: boolean): fs.BigIntStats | null | undefined {
  try {
    return follow ? fs.statSync(path, BIG) : fs.lstatSync(path, BIG);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
}

export function realpathOpt(path: string): string | undefined {
  try {
    return fs.realpathSync.native(path);
  } catch {
    return undefined;
  }
}

function readlinkOpt(path: string): string | undefined {
  try {
    return fs.readlinkSync(path);
  } catch {
    return undefined;
  }
}

function recordHop(
  hops: Map<string, LinkHop>,
  next: string,
  ls: fs.BigIntStats,
  hasMore: boolean,
): string | undefined {
  const target = readlinkOpt(next);
  if (target === undefined || target === "" || target.includes("\0")) return undefined;
  if (target.endsWith("/") && !hasMore) return undefined;
  const hop: LinkHop = [next, stampOf(ls), target];
  const prev = hops.get(next);
  if (prev !== undefined && (!sameStamp(prev[1], hop[1]) || prev[2] !== hop[2])) return undefined;
  hops.set(next, hop);
  return target;
}

function resolveSymlink(
  abs: string,
  realDir: string,
): { readonly real: string; readonly hops: readonly LinkHop[] } | undefined {
  const real = realpathOpt(abs);
  const targetSt = real === undefined ? undefined : statOpt(real, false);
  if (real === undefined || targetSt?.isFile() !== true) return undefined;
  const hops = new Map<string, LinkHop>();
  const queue = [basename(abs)];
  let [cur, followed, lastFile] = [realDir, 0, false];
  while (queue.length > 0) {
    const part = queue.shift() ?? "";
    if (part === "" || part === ".") continue;
    if (part === "..") {
      [cur, lastFile] = [dirname(cur), false];
      continue;
    }
    const next = join(cur, part);
    const ls = statOpt(next, false);
    if (!ls) return undefined;
    if (ls.isSymbolicLink()) {
      if (++followed > MAX_SYMLINK_HOPS) return undefined;
      const target = recordHop(hops, next, ls, queue.length > 0);
      if (target === undefined) return undefined;
      if (target.startsWith("/")) cur = "/";
      queue.unshift(...target.split("/").filter((s) => s !== "" && s !== "."));
      lastFile = false;
      continue;
    }
    if (queue.length > 0 && !ls.isDirectory()) return undefined;
    [cur, lastFile] = [next, ls.isFile()];
  }
  return cur === real && lastFile && hops.size > 0 ? { real, hops: [...hops.values()] } : undefined;
}

export function resolveLedgerLoc(abs: string, realDir: string): LedgerLoc | undefined {
  const ls = statOpt(abs, false);
  if (ls === undefined) return undefined;
  if (ls === null || ls.isFile()) return [abs, realDir, join(realDir, basename(abs)), null];
  if (!ls.isSymbolicLink()) return undefined;
  const linked = resolveSymlink(abs, realDir);
  return linked === undefined ? undefined : [abs, realDir, linked.real, linked.hops];
}

function validHops(hops: readonly LinkHop[]): boolean {
  for (const [hopPath, hopStamp, hopTarget] of hops) {
    const ls = statOpt(hopPath, false);
    if (
      ls?.isSymbolicLink() !== true ||
      !sameStamp(stampOf(ls), hopStamp) ||
      readlinkOpt(hopPath) !== hopTarget
    )
      return false;
  }
  return true;
}

export function validPath(loc: LedgerLoc): boolean {
  const [abs, dir, real, hops] = loc;
  if (realpathOpt(dirname(abs)) !== dir) return false;
  if (hops === null) {
    const ls = statOpt(abs, false);
    if (ls === undefined || (ls !== null && !ls.isFile())) return false;
  } else {
    if (hops.length === 0 || !validHops(hops) || realpathOpt(abs) !== real) return false;
    const rt = statOpt(real, false);
    if (rt === null || rt === undefined || !rt.isFile()) return false;
  }
  if (hasForbiddenName(real)) return false;
  try {
    return !suffixesOf(real).some(isForbiddenSuffix);
  } catch {
    return false;
  }
}

export function hashFd(fd: number, len: bigint): string | undefined {
  if (len > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  const [h, buf] = [createHash("sha256"), Buffer.allocUnsafe(CHUNK)];
  let pos = 0n;
  while (pos < len) {
    const want = len - pos < BigInt(CHUNK) ? Number(len - pos) : CHUNK;
    const n = fs.readSync(fd, buf, 0, want, Number(pos));
    if (n <= 0) return undefined;
    h.update(buf.subarray(0, n));
    pos += BigInt(n);
  }
  return h.digest("hex");
}
/** A bounded content witness for a recent archive, guarded by its descriptor stamp. */
export function anchorArchive(path: string, exp: Stamp): string | Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const st = fs.fstatSync(fd, BIG);
    if (!st.isFile() || !sameStamp(stampOf(st), exp)) return undefined;
    const anchors = anchorsFor(st.size);
    const res = anchors === undefined ? hashFd(fd, st.size) : readAnchors(fd, st.size, anchors);
    return res !== undefined && sameStamp(stampOf(fs.fstatSync(fd, BIG)), exp) ? res : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
export function verifyTail(
  fd: number,
  off: bigint,
  delta: bigint,
  st: fs.BigIntStats,
  inv: Inv,
): boolean {
  const chunk = Buffer.allocUnsafe(Number(delta));
  for (let done = 0; done < chunk.length;) {
    const n = fs.readSync(fd, chunk, done, chunk.length - done, Number(off) + done);
    if (n <= 0) return false;
    done += n;
  }
  const st2 = fs.fstatSync(fd, BIG);
  if (st2.size !== st.size || st2.mtimeNs !== st.mtimeNs || st2.ctimeNs !== st.ctimeNs)
    return false;
  const rows = parseDeltaRows(chunk);
  return rows !== null && !rows.some((row) => inv(row));
}
/** True when `len` hashed bytes are intact and only whole, well-formed rows follow them. */
export function wholeRowsFollow(
  fd: number,
  len: bigint,
  hash: string,
  st: fs.BigIntStats,
): boolean {
  const delta = st.size - len;
  if (delta > BigInt(DEFAULT_TAIL_MAX_BYTES)) return false;
  try {
    return hashFd(fd, len) === hash && verifyTail(fd, len, delta, st, () => false);
  } catch {
    return false;
  }
}

const ANCHOR = 4096;
const FULL_HASH_BYTES = 2n * 1024n * 1024n;
export type PrefixRead = {
  readonly len: bigint;
  readonly hash: string;
  readonly endsRow: boolean;
};
const anchorsFor = (len: bigint): Buffer | undefined =>
  len > FULL_HASH_BYTES ? Buffer.alloc(3 * ANCHOR) : undefined;
const anchorStarts = (len: number): number[] => [0, Math.floor((len - ANCHOR) / 2), len - ANCHOR];

function readAnchors(fd: number, len: bigint, now: Buffer): Buffer | undefined {
  for (const [i, start] of anchorStarts(Number(len)).entries())
    for (let done = 0; done < ANCHOR;) {
      const n = fs.readSync(fd, now, i * ANCHOR + done, ANCHOR - done, start + done);
      if (n <= 0) return undefined;
      done += n;
    }
  return now;
}

export function prefixIntact(fd: number, { len, hash }: PrefixRead): boolean {
  return hashFd(fd, len) === hash;
}

export function sameSegs(
  a: Rev,
  b: Rev,
  end: number,
  racy?: ReadonlyMap<string, ArchiveAnchor>,
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < end; i++) {
    const [l, r] = [a[i], b[i]];
    if (l === undefined || r === undefined || l[0] !== r[0] || !sameStamp(l[1], r[1])) return false;
    const expected = racy?.get(r[0]);
    if (expected === undefined) continue;
    const current = r[1] === null ? undefined : anchorArchive(r[0], r[1]);
    if (
      typeof expected === "string"
        ? current !== expected
        : !Buffer.isBuffer(current) || !current.equals(expected)
    )
      return false;
  }
  return true;
}

export function sameActiveRev(loc: LedgerLoc, before: Rev, expected: Stamp | null): boolean {
  const real = loc[2];
  const after = captureLedgerRevision(real);
  const act = after[after.length - 1];
  return (
    validPath(loc) &&
    sameSegs(before, after, after.length - 1) &&
    act !== undefined &&
    act[0] === real &&
    sameStamp(act[1], expected)
  );
}
