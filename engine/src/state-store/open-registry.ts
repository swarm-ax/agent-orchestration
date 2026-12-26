// Process-local (dev, ino) registry of open on-disk DatabaseSync handles (#2067 r2 F1).
import { lstatSync, statSync } from "node:fs";

const openCounts = new Map<string, number>();
const fileId = (p: string, follow: boolean): string | undefined => {
  try {
    const s = (follow ? statSync : lstatSync)(p, { bigint: true, throwIfNoEntry: false });
    return s === undefined ? undefined : `${String(s.dev)}:${String(s.ino)}`;
  } catch {
    return undefined;
  }
};
const hasId = (p: string) =>
  [false, true].some((f) => (openCounts.get(fileId(p, f) ?? "") ?? 0) > 0);

/** True when any on-disk DatabaseSync handle in this process is open on `path` (or its base db). */
export function isStoreOpenInProcess(path: string): boolean {
  const s = ["-wal", "-shm", "-journal"].find((ext) => path.endsWith(ext));
  return hasId(path) || (s !== undefined && hasId(path.slice(0, -s.length)));
}
/** Registers an open on-disk DatabaseSync handle by (dev, ino); returned releaser is idempotent. */
export function trackOpenStore(path: string): () => void {
  const id = fileId(path, true);
  if (id === undefined) return () => undefined;
  openCounts.set(id, (openCounts.get(id) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const n = (openCounts.get(id) ?? 1) - 1;
    if (n <= 0) openCounts.delete(id);
    else openCounts.set(id, n);
  };
}
/** Closes a DatabaseSync handle and always releases its registry count even if close throws. */
export function closeTracked(db: { close(): void }, release: () => void): void {
  try {
    db.close();
  } finally {
    release();
  }
}
