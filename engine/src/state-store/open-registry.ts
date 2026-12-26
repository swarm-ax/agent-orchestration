// Process-local (dev, ino) registry & canonical path gate for on-disk DatabaseSync handles (#2067).
import { lstatSync, statSync } from "node:fs";
import { basename, sep } from "node:path";
import { getEnvironmentData, isMainThread, setEnvironmentData } from "node:worker_threads";

import { canonicalPath } from "./path.ts";

const EXTS = ["-wal", "-shm", "-journal"] as const;
const K = "ao.stateStore.workerOpens";
const [counts, paths] = [new Map<string, number>(), new Map<string, number>()];
let sab = getEnvironmentData(K) as SharedArrayBuffer | undefined;
if (isMainThread && !sab) setEnvironmentData(K, (sab = new SharedArrayBuffer(4)));
const wOpens = sab instanceof SharedArrayBuffer ? new Int32Array(sab) : undefined;
const statId = (p: string, follow: boolean): string | null | false => {
  try {
    const s = (follow ? statSync : lstatSync)(p, { bigint: true, throwIfNoEntry: false });
    return s ? `${String(s.dev)}:${String(s.ino)}` : null;
  } catch {
    return false;
  }
};
const side = (p: string) => EXTS.some((s) => basename(p).toLowerCase().endsWith(s));
const has = (p: string) => [false, true].some((f) => counts.has(String(statId(p, f))));
const liveSide = (p: string): boolean => {
  const id = statId(p, true);
  if (typeof id !== "string") return false;
  for (const b of paths.keys()) if (EXTS.some((e) => statId(`${b}${e}`, true) === id)) return true;
  return false;
};
const fail = (why: string, act: string, lock = true) =>
  Object.assign(new Error(`${why}; action: ${act}`), lock ? { errcode: 5 } : {});
const PATH_ACT = "pass a canonical local file path without URI scheme, NUL, or trailing slash";
const badPath = () => fail("State store path identity cannot be proven", PATH_ACT, false);
/** Resolves one canonical path for SQLite & registry; fails closed with action: on any doubt. */
export function prepareStorePath(raw: string, followLeaf: boolean, mainOnly = false): string {
  if (mainOnly && !isMainThread) throw fail("State store busy in worker", "use the main thread");
  const u = raw.slice(0, 5).toLowerCase() === "file:";
  const bad = !raw || raw === ":memory:" || raw.includes("\0") || u;
  if (bad || raw.endsWith("/") || raw.endsWith(sep)) throw badPath();
  const cwd = process.cwd();
  const [eff, real] = [canonicalPath(raw, cwd, undefined, followLeaf), canonicalPath(raw, cwd)];
  if (statId(real, true) === false) throw badPath();
  if (side(raw) || side(eff) || side(real) || liveSide(real))
    throw fail("State store sidecar refused", "pass the main database file path, not a sidecar");
  return eff;
}
/** True in worker threads, when any worker holds a store, or when `path` is open in this process. */
export function isStoreOpenInProcess(path: string): boolean {
  const w = wOpens !== undefined && Atomics.load(wOpens, 0) > 0;
  if (!isMainThread || w || has(path) || liveSide(path)) return true;
  const s = EXTS.find((e) => path.toLowerCase().endsWith(e));
  return s !== undefined && has(path.slice(0, -s.length));
}
/** Prepares a canonical path and refuses if any handle on that file is already open in process. */
export function requireClosedStorePath(raw: string, followLeaf: boolean): string {
  const path = prepareStorePath(raw, followLeaf, true);
  if (isStoreOpenInProcess(path)) throw fail("State store already open", "close the active handle");
  return path;
}
const bump = (m: Map<string, number>, k: string, d: number) => {
  const n = (m.get(k) ?? 0) + d;
  if (n <= 0) m.delete(k);
  else m.set(k, n);
};
/** Registers an open on-disk DatabaseSync handle by (dev, ino) & path; releaser is idempotent. */
export function trackOpenStore(path: string): () => void {
  const id = statId(path, true);
  if (typeof id !== "string") return () => undefined;
  const adj = (d: number) => {
    bump(counts, id, d);
    bump(paths, path, d);
    if (!isMainThread && wOpens) Atomics.add(wOpens, 0, d);
  };
  adj(1);
  let done = false;
  return () => (done ? undefined : ((done = true), adj(-1)));
}
/** Closes a DatabaseSync handle and always releases its registry count even if close throws. */
export function closeTracked(db: { close(): void }, release: () => void): void {
  try {
    db.close();
  } finally {
    release();
  }
}
