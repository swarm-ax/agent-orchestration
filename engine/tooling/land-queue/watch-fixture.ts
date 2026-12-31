import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { serviceLock, stateDir, tryLock, writeHealth } from "../../src/queue-watch/store.ts";

export function saveHealth(dir: string, stopped: boolean, lastOk: Date): void {
  const at = lastOk.toISOString();
  const counts = { activeWatches: 0, consecutiveErrors: 0 };
  writeHealth(dir, { pid: 1, startedAt: at, lastOkAt: at, ...counts, lastError: "", stopped });
}

export type WatchHome = { home: string; dir: string; names: (folder: string) => string[] };

/** A temporary HOME in which the queue watch runs unless `running` is false. */
export function watchHome(t: TestContext, running = true): WatchHome {
  const home = mkdtempSync(join(tmpdir(), "ao-queue-watch-"));
  const dir = stateDir({ HOME: home }) ?? "";
  const release = running ? tryLock(serviceLock(dir), 0) : undefined;
  if (running) saveHealth(dir, false, new Date());
  t.after(() => {
    release?.();
    rmSync(home, { recursive: true, force: true });
  });
  const names = (folder: string) =>
    existsSync(join(dir, folder)) ? readdirSync(join(dir, folder)) : [];
  return { home, dir, names };
}
