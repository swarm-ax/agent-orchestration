import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../../tooling/parity/write-guard.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { comparable } from "../../../tooling/test-fixtures/lock-files.fixture.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { runOpsCommand, type OpsCommandResult } from "./entry.ts";

// Shared by the bulk `usage` capture tests: two identical sandboxes, one for the real `orch.py` and
// one for the port, compared byte for byte.
const root = new URL("../../../../", import.meta.url).pathname;
const ORCH = join(root, "skills/agent-orchestration/scripts/orch.py");
const KEY = pythonRegex(String.raw`"idempotency_key":"[0-9a-f]{32}"`);
export const CFG = "home/.config/agent-orchestration/";
export const LEDGER = `${CFG}ledger.jsonl`;
export const PROJECTS = "home/.claude/projects/";
export const ENABLED = "preferences:\n  ledger:\n    usage_enabled: true\n";
export const NOW = ["--now", "2026-12-21T10:00:00+01:00"];
export const BASE = ["--from", "claude", ...NOW];

export type Files = Record<string, string>;
export type Scenario = {
  name: string;
  from?: string;
  files?: Files;
  links?: Files;
  args?: string[];
  env?: Files;
  runs?: number;
};

export const flow = (window: string): string =>
  `models: [{id: claude-opus-5-5, context_window:${window}}]\n`;
export const recorded = (keys: number): string =>
  Array.from({ length: keys }, (_, at) =>
    JSON.stringify({ event: "usage", run_key: `k${at}` }),
  ).join("\n") + "\n";

export function sandbox(spec: Scenario): string {
  const dir = mkdtempSync(join(tmpdir(), "usage-sessions-"));
  const files = {
    [`${CFG}assets.yaml`]: ENABLED,
    "home/.local/state/agent-orchestration/host-id": "abc123\n",
    ...spec.files,
  };
  mkdirSync(join(dir, "work"), { recursive: true });
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  for (const [path, to] of Object.entries(spec.links ?? {})) symlinkSync(to, join(dir, path));
  return dir;
}

export function snapshot(dir: string, prefix = ""): string[] {
  return readdirSync(dir)
    .toSorted()
    .flatMap((name) => {
      const path = join(dir, name);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) return [`${prefix}${name} ->`];
      if (info.isDirectory()) return snapshot(path, `${prefix}${name}/`);
      const text = comparable(path, readFileSync(path).toString("latin1"))
        .split(KEY)
        .join('"idempotency_key"');
      return [`${prefix}${name} ${(info.mode & 0o777).toString(8)} ${text}`];
    });
}

export const envFor = (dir: string, spec: Scenario): Files => ({
  HOME: join(dir, "home"),
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  ...(process.env.TZ === undefined ? {} : { TZ: process.env.TZ }),
  ...spec.env,
});
export const python = (dir: string, spec: Scenario, args: string[]): OpsCommandResult => {
  const out = spawnSync("python3", ["-I", ORCH, "usage", ...args], {
    cwd: join(dir, "work"),
    env: envFor(dir, spec),
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  return { status: "handled", exitCode: out.status ?? -1, stdout: out.stdout, stderr: out.stderr };
};
export const port = (dir: string, spec: Scenario, args: string[]): OpsCommandResult =>
  guardDefer(["usage", ...args], () =>
    runOpsCommand("usage", args, { cwd: join(dir, "work"), env: envFor(dir, spec) }),
  );

export async function compare(specs: Scenario[]): Promise<void> {
  for (const spec of specs)
    await test(spec.name, () => {
      const [py, ts] = [sandbox(spec), sandbox(spec)];
      const args = ["--from", spec.from ?? "claude", ...NOW, ...(spec.args ?? [])];
      try {
        for (let run = 0; run < (spec.runs ?? 1); run++) {
          const expected = python(py, spec, args);
          assert.equal(expected.status === "handled" && expected.exitCode, 0);
          assert.deepEqual(port(ts, spec, args), expected);
          assert.deepEqual(snapshot(ts), snapshot(py));
        }
      } finally {
        rmSync(py, { recursive: true, force: true });
        rmSync(ts, { recursive: true, force: true });
      }
    });
}

export async function deferAll(specs: Scenario[], fallback: string[]): Promise<void> {
  for (const spec of specs)
    await test(`defers ${spec.name}`, () => {
      const dir = sandbox(spec);
      try {
        const before = snapshot(dir);
        assert.equal(port(dir, spec, spec.args ?? fallback).status, "defer");
        assert.deepEqual(snapshot(dir), before);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
}

/** Each spec defers without a write, and Python does capture one session from it. */
export async function climbAll(specs: Scenario[], fallback: string[]): Promise<void> {
  for (const spec of specs)
    await test(`defers a .. in ${spec.name}, where Python captures the session`, () => {
      const dir = sandbox(spec);
      try {
        const args = spec.args ?? fallback;
        const before = snapshot(dir);
        assert.equal(port(dir, spec, args).status, "defer");
        assert.deepEqual(snapshot(dir), before);
        const captured = python(dir, spec, args);
        assert.ok(captured.status === "handled" && captured.stdout.includes("1 recorded"));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
}
