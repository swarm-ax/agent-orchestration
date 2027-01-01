import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { runProbeCapabilities } from "../../src/commands/assets/entry.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";

const ORCH = fileURLToPath(
  new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
export const NOW = "2026-12-25T12:00:00Z";
export const EMPTY_ASSETS = "version: 1\nproviders:\n";

export function quarantine(provider = "pool-a", stamp = "2026-12-25T10:00:00Z"): object[] {
  return Array.from({ length: 12 }, (_, index) =>
    index % 3 === 0
      ? {
          event: "dispatch-check",
          ts: stamp,
          harness: "h",
          provider,
          result: "mismatch",
          mismatches: ["effort"],
        }
      : { event: "failure", ts: stamp, harness: "h", provider_instance: provider, field: "effort" },
  );
}

export function checks(stamp: string, count: number): object[] {
  return Array.from({ length: count }, () => ({
    event: "dispatch-check",
    ts: stamp,
    harness: "h",
    provider: "pool-a",
    result: "ok",
  }));
}

export function jsonl(rows: readonly object[]): string {
  return rows.map((row) => JSON.stringify(row) + "\n").join("");
}

export type Fixture = {
  cwd: string;
  env: Record<string, string>;
};

export function fixture(t: TestContext, assets?: string): Fixture {
  const cwd = mkdtempSync(join(tmpdir(), "ao-probe-cap-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = {
    HOME: cwd,
    TMPDIR: cwd,
    PATH: "/usr/bin:/bin",
    AO_REQUIRE_ENGINE_SANDBOX: "1",
    TZ: "UTC",
    AO_NATIVE: "0",
    AO_LEDGER_CACHE: "0",
  };
  if (assets !== undefined) writeFileSync(join(cwd, "assets.yaml"), assets);
  return { cwd, env };
}

export function snapshot(cwd: string): object {
  return readdirSync(cwd, { withFileTypes: true }).map((item) => [
    item.name,
    item.isFile()
      ? readFileSync(join(cwd, item.name))
      : item.isDirectory()
        ? snapshot(join(cwd, item.name))
        : "link",
  ]);
}

export function python(
  argv: readonly string[],
  { cwd, env }: Fixture,
): { status: string; exitCode: number | null; stdout: string; stderr: string } {
  const result = spawnSync("python3", ["-I", "-B", ORCH, "probe", ...argv], {
    cwd,
    env,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return {
    status: "handled",
    exitCode: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

export function native(
  argv: readonly string[],
  input: Fixture,
): ReturnType<typeof runProbeCapabilities> {
  const before = snapshot(input.cwd);
  const result = runProbeCapabilities(argv, input);
  assert.deepEqual(snapshot(input.cwd), before);
  return result;
}

export function compare(
  t: TestContext,
  argv: readonly string[],
  setup: (input: Fixture) => void,
  match: RegExp,
): void {
  const oracle = fixture(t, EMPTY_ASSETS);
  const engine = fixture(t, EMPTY_ASSETS);
  setup(oracle);
  setup(engine);
  const args = ["--capabilities", "--assets", "assets.yaml", ...argv];
  const expected = python(args, oracle);
  assert.equal(expected.exitCode, 0, expected.stderr);
  assert.match(expected.stdout, match);
  assert.deepEqual(native(args, engine), expected);
}
