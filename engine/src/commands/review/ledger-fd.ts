// Reads of one open ledger descriptor: its stamp, its hashed prefix and the rows appended to it.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import * as fs from "node:fs";

import {
  DEFAULT_TAIL_MAX_BYTES,
  parseDeltaRows,
  sameStamp,
  type SegmentStamp as Stamp,
  type TailInvalidates as Inv,
} from "./tail-guard.ts";

const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = fs.constants;
export const CHUNK = 64 * 1024;
export const BIG: { readonly bigint: true } = { bigint: true };
export const stampOf = (s: fs.BigIntStats): Stamp => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs];
export const sameInode = (a: Stamp, b: Stamp): boolean =>
  sameStamp(b, b) && BigInt(a[0]) === BigInt(b[0]) && BigInt(a[1]) === BigInt(b[1]);
/** Appending is the only write a ledger takes, so its file keeps its inode and never shrinks. */
export const sameOrGrown = (was: Stamp | null, now: Stamp | null): boolean =>
  was === null || now === null
    ? was === now
    : sameStamp(was, now) || (sameInode(was, now) && BigInt(now[2]) > BigInt(was[2]));

export function hashFd(fd: number, len: bigint): string | undefined {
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
  /** The first, middle and last 4 KiB of a prefix too long to hash under the reviews lock. */
  readonly anchors: Buffer | undefined;
  readonly endsRow: boolean;
};
export const anchorsFor = (len: bigint): Buffer | undefined =>
  len > FULL_HASH_BYTES ? Buffer.alloc(3 * ANCHOR) : undefined;
const anchorStarts = (len: number): number[] => [0, Math.floor((len - ANCHOR) / 2), len - ANCHOR];

/** Copies the part of each anchor that `chunk`, read at `pos`, holds. */
export function keepAnchors(anchors: Buffer, len: number, pos: number, chunk: Buffer): void {
  for (const [i, start] of anchorStarts(len).entries()) {
    const from = Math.max(start, pos);
    const to = Math.min(start + ANCHOR, pos + chunk.length);
    if (from < to) chunk.copy(anchors, i * ANCHOR + from - start, from - pos, to - pos);
  }
}
function readAnchors(fd: number, len: bigint, now: Buffer): Buffer | undefined {
  for (const [i, start] of anchorStarts(Number(len)).entries())
    for (let done = 0; done < ANCHOR;) {
      const n = fs.readSync(fd, now, i * ANCHOR + done, ANCHOR - done, start + done);
      if (n <= 0) return undefined;
      done += n;
    }
  return now;
}

export function prefixIntact(fd: number, { len, hash, anchors }: PrefixRead): boolean {
  if (anchors === undefined) return hashFd(fd, len) === hash;
  return readAnchors(fd, len, Buffer.alloc(anchors.length))?.equals(anchors) ?? false;
}
