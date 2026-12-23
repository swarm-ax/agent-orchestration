// Differential parity of the ported `check` against `python3 -I orch.py check`: what the port
// handles must match byte for byte, and everything with something to report must defer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { runOpsCommand } from "./entry.ts";

const root = new URL("../../../../", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const example = join(root, "skills/agent-orchestration/assets/assets.example.yaml");
const shipped = readFileSync(example, "utf8");

type Case = {
  name: string;
  args?: string[];
  files?: Record<string, string>;
  env?: Record<string, string>;
  defers?: boolean;
  oldGh?: boolean;
  repoRoot?: boolean;
};

const assets = (body: string): Partial<Case> => ({
  args: ["--assets", "a.yaml"],
  files: { "work/a.yaml": body },
});
const prefs = (body: string): Partial<Case> => assets(`preferences:\n  ${body}\n`);
const providers = (...rows: string[]): Partial<Case> =>
  assets(`providers:\n${rows.map((row) => `  - ${row}\n`).join("")}`);
const host = (files: Record<string, string>, over: Partial<Case> = {}): Partial<Case> => ({
  args: ["--assets", example],
  files,
  ...over,
});
const handled = (name: string, extra: Partial<Case>): Case => ({ name, ...extra });
const deferred = (name: string, extra: Partial<Case>): Case => ({ name, ...extra, defers: true });
const lock = (updatedAt: string): Record<string, string> => ({
  "home/.agents/.skill-lock.json": JSON.stringify({
    skills: { "agent-orchestration": { updatedAt } },
  }),
});

const cases: Case[] = [
  handled("example from the repository root, as CI runs it", {
    args: ["--assets", "skills/agent-orchestration/assets/assets.example.yaml"],
    repoRoot: true,
  }),
  handled("example, --full", { args: ["--assets", example, "--full"] }),
  handled("example as the default assets file", {
    files: { "home/.config/agent-orchestration/assets.yaml": shipped },
  }),
  handled("empty assets", assets("")),
  handled("a changed boolean", prefs("report_acks: true")),
  handled("matching engine pin", host({}, { env: { AO_ENGINE: "python" } })),
  handled("fresh install record", host(lock(new Date().toISOString()))),
  handled("standard codex tier", host({ "home/.codex/config.toml": 'service_tier = "default"\n' })),
  deferred("missing assets", { args: ["--assets", "none.yaml"] }),
  deferred("no default assets", {}),
  deferred("unknown key", prefs("nope: 1")),
  deferred("low threshold out of range", prefs("low_threshold: 101")),
  deferred("changed bound", prefs("low_threshold: 80")),
  deferred("null engine", prefs("runtime: {engine: null}")),
  deferred("wrong type", prefs("report_acks: 1")),
  deferred("duplicate key", assets("version: 1\nversion: 1\n")),
  deferred("odd indentation", assets("version: 1\n   updated: 2\n")),
  deferred("tab", assets("preferences:\n\treport_acks: true\n")),
  deferred("own-line flow map", assets("preferences:\n  {report_acks: true}\n")),
  deferred("followups", assets("followups: []\n")),
  deferred("harness overlay", assets("harnesses: {h: {}}\n")),
  deferred("provider without id", providers("policy: normal")),
  deferred("bad provider policy", providers("{id: a, policy: nope}")),
  deferred("duplicate provider", providers("{id: a}", "{id: a}")),
  deferred(
    "shared probe account",
    providers("{id: a, probe: {kind: claude}}", "{id: b, probe: {kind: claude}}"),
  ),
  deferred("local catalog", {
    ...assets(""),
    files: { "work/a.yaml": "", "work/catalog.local.yaml": "models: []\n" },
  }),
  deferred("another catalog", { args: ["--assets", example, "--catalog", "x.yaml"] }),
  deferred("available pairs", { args: ["--assets", example, "--available", "a:b"] }),
  deferred("--now", { args: ["--assets", example, "--now", "2030-01-01T00:00:00+00:00"] }),
  deferred("engine override", host({}, { env: { AO_ENGINE: "ts" } })),
  deferred("native override", host({}, { env: { AO_NATIVE: "0" } })),
  deferred("stale install record", host(lock("2001-01-01T00:00:00+00:00"))),
  deferred("fast codex tier", host({ "home/.codex/config.toml": 'service_tier = "fast"\n' })),
  deferred("fast claude mode", host({ "home/.claude/settings.json": '{"fastMode": true}' })),
  deferred("old gh", host({}, { oldGh: true })),
  deferred(
    "auto-activating policy",
    host({ "work/AGENTS.md": "## Orchestration\n\n- High risk: class:auto-activating\n" }),
  ),
  deferred(
    "unknown policy key",
    host({ "work/AGENTS.md": '## Orchestration\n\n- Retro: {"nope": 1}\n' }),
  ),
];

function lay(dir: string, spec: Case): Record<string, string> {
  for (const [path, body] of Object.entries(spec.files ?? {})) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  for (const name of ["work", "home", "bin"]) mkdirSync(join(dir, name), { recursive: true });
  if (spec.oldGh === true) {
    writeFileSync(join(dir, "bin/gh"), "#!/bin/sh\necho 'gh version 2.0.0'\n");
    chmodSync(join(dir, "bin/gh"), 0o755);
  }
  return {
    HOME: join(dir, "home"),
    PATH: `${join(dir, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    ...spec.env,
  };
}

for (const spec of cases) {
  await test(`check ${spec.name}`, () => {
    const dir = mkdtempSync(join(tmpdir(), "check-parity-"));
    try {
      const env = lay(dir, spec);
      const cwd = spec.repoRoot === true ? root : join(dir, "work");
      const port = runOpsCommand("check", spec.args ?? [], { cwd, env });
      if (spec.defers === true) {
        assert.equal(port.status, "defer", JSON.stringify(port));
        return;
      }
      const run = spawnSync("python3", ["-I", orch, "check", ...(spec.args ?? [])], {
        cwd,
        env,
        encoding: "utf8",
        timeout: 30_000,
      });
      assert.deepEqual(port, {
        status: "handled",
        exitCode: run.status,
        stdout: run.stdout,
        stderr: run.stderr,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
