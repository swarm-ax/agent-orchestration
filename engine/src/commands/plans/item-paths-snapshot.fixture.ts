import assert from "node:assert/strict";
import { chmodSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

const isLock = (n: string): boolean =>
  [".sqlite", ".sqlite-wal", ".sqlite-shm", ".sqlite-journal"].some((s) => n.endsWith(`.lock${s}`));

function header(tag: number, mode: number): Buffer {
  const buf = Buffer.allocUnsafe(5);
  buf[0] = tag;
  buf.writeUInt32BE(mode, 1);
  return buf;
}

/** Snapshots every entry under `dir` (files, symlinks, dirs, specials) with type tag, mode, and raw bytes. */
export function snapshotOthers(dir: string, origReal: string): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  const walk = (cur: string): void => {
    for (const name of readdirSync(cur)) {
      const full = join(cur, name);
      const st = lstatSync(full);
      if (st.isDirectory()) {
        out[full] = header(2, st.mode & 0o7777);
        walk(full);
      } else if (st.isSymbolicLink()) {
        if (full !== origReal)
          out[full] = Buffer.concat([
            header(1, st.mode & 0o7777),
            readlinkSync(full, { encoding: "buffer" }),
          ]);
      } else if (st.isFile()) {
        if (!isLock(name) && full !== origReal)
          out[full] = Buffer.concat([header(0, st.mode & 0o7777), readFileSync(full)]);
      } else {
        out[full] = header(3, st.mode & 0o177777);
      }
    }
  };
  walk(dir);
  return out;
}

export type LockedGuard = {
  readonly path: string;
  readonly ino: number;
  readonly dev: number;
  readonly mode: number;
  readonly snap: Record<string, Buffer>;
};

/** Temporarily chmods `locked` to `0o700` to snapshot its full subtree, then restores its mode. */
export function captureLockedGuard(dir: string, origReal: string, locked: string): LockedGuard {
  const st = lstatSync(locked);
  assert.ok(st.isDirectory(), `expected directory: ${locked}`);
  const mode = st.mode & 0o7777;
  chmodSync(locked, 0o700);
  try {
    return { path: locked, ino: st.ino, dev: st.dev, mode, snap: snapshotOthers(dir, origReal) };
  } finally {
    chmodSync(locked, mode);
  }
}

/** Asserts `locked` still has identical type, mode, ino, and dev, then verifies its full subtree bytes. */
export function verifyLockedGuard(dir: string, origReal: string, guard: LockedGuard): void {
  const st = lstatSync(guard.path);
  assert.ok(st.isDirectory(), `locked entry is no longer a directory: ${guard.path}`);
  assert.equal(st.mode & 0o7777, guard.mode, `locked dir mode changed: ${guard.path}`);
  assert.equal(st.ino, guard.ino, `locked dir inode changed: ${guard.path}`);
  assert.equal(st.dev, guard.dev, `locked dir device changed: ${guard.path}`);
  chmodSync(guard.path, 0o700);
  try {
    assert.deepEqual(snapshotOthers(dir, origReal), guard.snap, `subtree changed: ${guard.path}`);
  } finally {
    chmodSync(guard.path, guard.mode);
  }
}
