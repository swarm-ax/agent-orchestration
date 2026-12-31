import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { stateDir } from "../../src/queue-watch/state-dir.ts";
import { serviceLock, tryLock, writeHealth } from "../../src/queue-watch/store.ts";

export function saveHealth(dir: string, over: { stopped?: boolean; once?: boolean }): void {
  const at = new Date().toISOString();
  const counts = { activeWatches: 0, consecutiveErrors: 0 };
  const state = { ...counts, lastError: "", stopped: false, once: false, ...over };
  writeHealth(dir, { pid: 1, startedAt: at, lastOkAt: at, ...state });
}

export type WatchHome = { home: string; dir: string; names: (folder: string) => string[] };

/** A temporary HOME in which the queue watch runs unless `running` is false. */
export function watchHome(t: TestContext, running = true): WatchHome {
  const home = mkdtempSync(join(tmpdir(), "ao-queue-watch-"));
  const dir = stateDir({ HOME: home }) ?? "";
  const release = running ? tryLock(serviceLock(dir), 0) : undefined;
  if (running) saveHealth(dir, {});
  t.after(() => {
    release?.();
    rmSync(home, { recursive: true, force: true });
  });
  const names = (folder: string) =>
    existsSync(join(dir, folder)) ? readdirSync(join(dir, folder)) : [];
  return { home, dir, names };
}

/** Keeps the state busy, as another process that changes a watch does. */
export function holdState(dir: string): () => void {
  let release = tryLock(join(dir, "state.lock"), 0);
  assert.ok(release !== undefined);
  return () => {
    release?.();
    release = undefined;
  };
}
