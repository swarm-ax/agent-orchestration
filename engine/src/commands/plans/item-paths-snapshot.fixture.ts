import assert from "node:assert/strict";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
} from "node:fs";

const SEP = Buffer.from("/");
const LOCK_SUFFIXES = [
  ".lock.sqlite",
  ".lock.sqlite-wal",
  ".lock.sqlite-shm",
  ".lock.sqlite-journal",
].map((s) => Buffer.from(s));

const isLockBuf = (n: Buffer): boolean =>
  LOCK_SUFFIXES.some((s) => n.length >= s.length && n.subarray(n.length - s.length).equals(s));

const joinBuf = (dir: Buffer, name: Buffer): Buffer =>
  dir.length > 0 && dir[dir.length - 1] === 0x2f
    ? Buffer.concat([dir, name])
    : Buffer.concat([dir, SEP, name]);

function stripTrailingSep(b: Buffer): Buffer {
  let end = b.length;
  while (end > 1 && b[end - 1] === 0x2f) end -= 1;
  return end === b.length ? b : b.subarray(0, end);
}

function header(tag: number, mode: number): Buffer {
  const buf = Buffer.allocUnsafe(5);
  buf[0] = tag;
  buf.writeUInt32BE(mode, 1);
  return buf;
}

/** Snapshots every entry under `dir` using raw Buffer paths (hex-keyed), type tag, mode, and raw bytes. */
export function snapshotOthers(dir: string, origReal: Buffer): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  const origBuf = stripTrailingSep(origReal);
  const walk = (cur: Buffer): void => {
    for (const name of readdirSync(cur, { encoding: "buffer" })) {
      const full = joinBuf(cur, name);
      const key = full.toString("hex");
      const st = lstatSync(full);
      if (st.isDirectory()) {
        out[key] = header(2, st.mode & 0o7777);
        walk(full);
      } else if (st.isSymbolicLink()) {
        if (!full.equals(origBuf))
          out[key] = Buffer.concat([
            header(1, st.mode & 0o7777),
            readlinkSync(full, { encoding: "buffer" }),
          ]);
      } else if (st.isFile()) {
        if (!isLockBuf(name) && !full.equals(origBuf))
          out[key] = Buffer.concat([header(0, st.mode & 0o7777), readFileSync(full)]);
      } else {
        out[key] = header(3, st.mode & 0o177777);
      }
    }
  };
  walk(stripTrailingSep(Buffer.from(dir, "utf8")));
  return out;
}

export type LockedGuard = {
  readonly path: string;
  readonly fd: number;
  readonly ino: number;
  readonly dev: number;
  readonly mode: number;
  readonly snap: Record<string, Buffer>;
  closed: boolean;
};

/** Idempotently closes the pinned directory fd on `guard`. */
export function closeLockedGuard(guard: LockedGuard | undefined): void {
  if (!guard || guard.closed) return;
  guard.closed = true;
  closeSync(guard.fd);
}

/** Temporarily chmods `locked` to `0o700` to open a pinned fd and snapshot its subtree, then restores mode. */
export function captureLockedGuard(dir: string, origReal: Buffer, locked: string): LockedGuard {
  const st = lstatSync(locked);
  assert.ok(st.isDirectory(), `expected directory: ${locked}`);
  const mode = st.mode & 0o7777;
  chmodSync(locked, 0o700);
  let fd: number | undefined;
  try {
    fd = openSync(locked, constants.O_RDONLY | constants.O_DIRECTORY);
    const snap = snapshotOthers(dir, origReal);
    chmodSync(locked, mode);
    return { path: locked, fd, ino: st.ino, dev: st.dev, mode, snap, closed: false };
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    try {
      chmodSync(locked, mode);
    } catch {
      // preserve original error while ensuring fd is already closed
    }
    throw error;
  }
}

/** Asserts `locked` is the exact same live directory (pinned fd, nlink > 0, mode, ino, dev) and subtree bytes match. */
export function verifyLockedGuard(dir: string, origReal: Buffer, guard: LockedGuard): void {
  try {
    const st = lstatSync(guard.path);
    assert.ok(st.isDirectory(), `locked entry is no longer a directory: ${guard.path}`);
    assert.equal(st.mode & 0o7777, guard.mode, `locked dir mode changed: ${guard.path}`);
    assert.equal(st.ino, guard.ino, `locked dir inode changed: ${guard.path}`);
    assert.equal(st.dev, guard.dev, `locked dir device changed: ${guard.path}`);
    const fst = fstatSync(guard.fd);
    assert.ok(fst.nlink > 0, `locked dir was unlinked/recreated: ${guard.path}`);
    assert.equal(fst.ino, st.ino, `locked dir fd inode mismatch: ${guard.path}`);
    assert.equal(fst.dev, st.dev, `locked dir fd device mismatch: ${guard.path}`);
    assert.equal(fst.mode & 0o7777, guard.mode, `locked dir fd mode mismatch: ${guard.path}`);
    chmodSync(guard.path, 0o700);
    try {
      assert.deepEqual(snapshotOthers(dir, origReal), guard.snap, `subtree changed: ${guard.path}`);
    } finally {
      chmodSync(guard.path, guard.mode);
    }
  } finally {
    closeLockedGuard(guard);
  }
}
