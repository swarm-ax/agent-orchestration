// The temporary cache directory and forge replies shared by the forge cache process tests.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import type { ForgeContext } from "../../src/commands/plans/forge-gh.ts";
import type { Exec, ExecOutcome } from "../../src/core/git-exec.ts";

export { Deferral } from "../../src/commands/shared/result.ts";

export const NOW = { micros: Date.UTC(2026, 11, 28, 12) * 1000, iso: "2026-12-28T12:00:00+00:00" };
export const OPTIONS = { ttlSeconds: 1800, batchSize: 100, timeoutSeconds: 20 };
export const OLD = "2026-12-01T00:00:00+00:00";
export const FRESH = "2026-12-28T11:59:00+00:00";
export const LATER = "2026-12-28T13:00:00+00:00";

export const reply = (body: unknown): ExecOutcome => ({
  kind: "exit",
  status: 0,
  stdout: new TextEncoder().encode(JSON.stringify(body)),
  stderr: new Uint8Array(),
});

export function sandbox(
  t: TestContext,
  exec: Exec,
  cache?: string,
): { ctx: ForgeContext; path: string; read: () => string } {
  const dir = mkdtempSync(join(tmpdir(), "forge-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, ".forge-states.json");
  if (cache !== undefined) writeFileSync(path, cache);
  const ctx: ForgeContext = {
    cwd: dir,
    env: { PATH: "/bin" },
    assetsPath: "assets.yaml",
    exec,
    probe: () => "runs",
  };
  return { ctx, path, read: () => readFileSync(path, "utf8") };
}

export const none: Exec = () => assert.fail("no forge call expected");
