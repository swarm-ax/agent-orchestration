import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { healthWriter, serviceLock } from "../../src/queue-watch/health.ts";
import { stateDir, tryLock } from "../../src/queue-watch/store.ts";

export function watchHome(
  t: TestContext,
  service: "running" | "enabled" | "stopped" | "absent",
): { env: { HOME: string; T3CODE_THREAD_ID: string; GH_TOKEN: string }; dir: string } {
  const home = mkdtempSync(join(tmpdir(), "ao-queue-hooks-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = {
    HOME: home,
    T3CODE_THREAD_ID: "thread-a",
    GH_TOKEN: "ghs_fixture_should_not_persist",
  };
  const dir = stateDir(env);
  assert.ok(dir !== undefined);
  if (service !== "absent") mkdirSync(join(dir, "watches"), { recursive: true });
  if (service === "enabled") writeFileSync(join(dir, "enabled"), "");
  if (service === "running" || service === "stopped") {
    const release = tryLock(serviceLock(dir), 0, "EXCLUSIVE");
    assert.ok(release);
    healthWriter(dir)(true, Date.now());
    if (service === "stopped") release();
    else t.after(release);
  }
  return { env, dir };
}
