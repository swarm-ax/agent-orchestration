import { statSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { isMainThread } from "node:worker_threads";

import { resolveStrictPath } from "./path.ts";

// General WAL readers/writers may coexist. Lineage and descriptor-based snapshots require exclusivity.
const activeHandles = new Map<DatabaseSync, { base: string; key: string }>();
function refuse(action: string): never {
  throw Object.assign(new Error("State store unavailable\naction: " + action), { errcode: 5 });
}
const identity = (path: string) => {
  const s = statSync(path, { bigint: true, throwIfNoEntry: false });
  return s === undefined ? undefined : `${s.dev}:${s.ino}`;
};
export function guardedPath(
  raw: string,
  mode: "shared" | "existing" | "private" = "private",
): string {
  if (!isMainThread) refuse("open the state store from the main thread or a separate OS process");
  const path = resolveStrictPath(raw, process.cwd(), undefined, { followLeaf: mode !== "private" });
  const sidecar = (name: string) =>
    ["-wal", "-shm", "-journal"].some((s) => name.toLowerCase().endsWith(s));
  if (sidecar(raw) || sidecar(path)) refuse("open the database instead of its sidecar");
  const suffixes = ["-wal", "-shm", "-journal"];
  for (const live of activeHandles.values()) {
    const sidecars = suffixes.map((s) => identity(live.base + s));
    for (const suffix of ["", ...suffixes]) {
      const key = identity(path + suffix);
      if (key === undefined) continue;
      if (live.key === key && (mode !== "shared" || path !== live.base || suffix !== ""))
        refuse("close or reuse the active store handle");
      if (sidecars.includes(key) && !(mode === "shared" && path === live.base && suffix !== ""))
        refuse("open the database instead of its sidecar");
    }
  }
  return path;
}
export function registerHandle(db: DatabaseSync): () => void {
  try {
    const base = db.location();
    const key = base === null ? undefined : identity(base);
    if (base === null || key === undefined) refuse("retry opening the state store");
    activeHandles.set(db, { base, key });
  } catch (error) {
    db.close();
    throw error;
  }
  return () => {
    if (!activeHandles.has(db)) return;
    if (db.isOpen) db.close();
    activeHandles.delete(db);
  };
}
