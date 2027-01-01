import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "../parity/regex.ts";
const ORCH = fileURLToPath(
  new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
export const NOW = "2026-12-25T12:00:00+00:00";

export const sample = { used_percent: 90, window: "5h", resets_at: "2026-12-25T17:00:00+00:00" };
export const grouped = { groups: [{ name: "fixture", models: ["model"], ...sample }] };
const oracle = String.raw`
import json, shutil, socket, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import orch
def forbidden(*args, **kwargs):
    raise AssertionError("unexpected provider or network")
sample = json.loads(sys.argv[3])
def codex(*args, **kwargs):
    if sample is None:
        return None, f"unverified (no sessions dir at {Path.home()}/.codex/sessions)"
    Path("sampled").write_text("codex\n")
    return sample, None
socket.create_connection = socket.socket.connect = forbidden
shutil.which = lambda *args, **kwargs: None
orch.probe_codex = codex
orch.probe_claude = orch.probe_antigravity = forbidden
sys.argv[0] = sys.argv[2]
raise SystemExit(orch.main(["probe", *sys.argv[4:]]))
`;

export function copies(
  t: TestContext,
  providers: string[] = ["codex"],
): { ts: string; py: string } {
  const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-probe-argv-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const base = join(root, "base");
  const ts = join(root, "ts");
  const py = join(root, "py");
  mkdirSync(base);
  writeFileSync(
    join(base, "assets.yaml"),
    `version: 1\nproviders:\n${providers.map((id) => `  - id: ${id}\n    status: ok\n`).join("")}`,
  );
  for (const dir of [ts, py]) {
    cpSync(base, dir, { recursive: true });
  }
  return { ts, py };
}

export const envFor = (cwd: string): Record<string, string> => ({
  HOME: cwd,
  TMPDIR: cwd,
  PATH: "/usr/bin:/bin",
  TZ: "UTC",
  LC_ALL: "C",
  AO_ENGINE: "ts",
  T3CODE_THREAD_ID: "fixture",
  AO_LEDGER_CACHE: "0",
  AO_HOST_ID: "probe-argv",
  AO_REQUIRE_ENGINE_SANDBOX: "1",
});

export function python(
  cwd: string,
  args: readonly string[],
  reading: typeof sample | typeof grouped | null = sample,
  overrides: NodeJS.ProcessEnv = {},
): { status: "handled"; exitCode: number | null; stdout: string; stderr: string } {
  const child = spawnSync(
    "python3",
    ["-I", "-B", "-c", oracle, dirname(ORCH), ORCH, JSON.stringify(reading), ...args],
    {
      cwd,
      env: { ...envFor(cwd), ...overrides },
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    },
  );
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  return { status: "handled", exitCode: child.status, stdout: child.stdout, stderr: child.stderr };
}

export function probeWithoutPython(
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): { exitCode: number | null; stdout: string; stderr: string } {
  const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
  const child = spawnSync(process.execPath, [cli, "probe", ...args], {
    cwd,
    env: { ...env, AO_ALLOW_PYTHON: "0" },
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.ifError(child.error);
  return { exitCode: child.status, stdout: child.stdout, stderr: child.stderr };
}

function fileBytes(path: string, name: string): Buffer | string {
  const bytes = readFileSync(path);
  if (name.endsWith(".lock.sqlite")) {
    assert.equal(bytes.subarray(0, 16).toString(), "SQLite format 3\0");
    // SQLite header bytes 96–99 are the writer library's version.
    bytes.fill(0, 96, 100);
  }
  if (name.endsWith(".jsonl")) {
    // Every new sample gets a random idempotency key in each engine.
    return bytes
      .toString()
      .replaceAll(
        pythonRegex('"idempotency_key":"[0-9a-f]{32}"', "g"),
        '"idempotency_key":"<uuid>"',
      );
  }
  return bytes;
}

export function snapshot(cwd: string): unknown {
  return readdirSync(cwd, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => [
      entry.name,
      entry.isDirectory()
        ? snapshot(join(cwd, entry.name))
        : fileBytes(join(cwd, entry.name), entry.name),
    ]);
}

export function noIO(): never {
  return assert.fail("probe argv decision attempted I/O");
}
