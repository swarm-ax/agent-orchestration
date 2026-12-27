import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { probeCodex } from "./entry-probe-live.ts";
import { runProbeCommand } from "./entry.ts";

const ORCH = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-25T12:00:00+00:00";
const FILE = "cfg/assets.yaml";
const EMPTY = "version: 1\nproviders:\n";
const HOST =
  EMPTY +
  `  - id: claude
    aliases: {other: [bramble-account]}
  - id: codex
    aliases: {t3: [local]}
followups:
  - kind: resume
    after: 2027-01-05T00:00:00+00:00
    needs: T3
`;

function fixture(t: TestContext) {
  const home = fs.mkdtempSync(
    join(
      process.env.TMPDIR?.startsWith("/var/tmp/") === true ? process.env.TMPDIR : "/var/tmp",
      "probe-cwd-",
    ),
  );
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, "work");
  const env = {
    HOME: home,
    TMPDIR: home,
    PATH: "/usr/bin:/bin",
    TZ: "UTC",
    AGENT_ORCHESTRATION_ASSETS: FILE,
    T3CODE_THREAD_ID: "fixture",
    AO_ENGINE: "python",
    _AO_HANDED_OFF: "1",
    AO_HOST_ID: "probe-test",
    CODEX_HOME: "local-codex",
  };
  return {
    cwd,
    env,
    samplers: { codex: (cfg, now, ctx) => probeCodex(cfg, now, ctx, env) },
  } satisfies NonNullable<Parameters<typeof runProbeCommand>[1]>;
}

function tree(cwd: string) {
  return fs
    .readdirSync(cwd, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      const path = join(cwd, name);
      const st = fs.statSync(path);
      return [
        name,
        st.mode & 0o777,
        st.isFile() && !name.endsWith(".sqlite")
          ? fs
              .readFileSync(path, "utf8")
              .replace(pythonRegex('"idempotency_key":"[a-f0-9]{32}"'), "ID")
          : st.size > 0,
      ];
    });
}

function compare(t: TestContext, flags: string[], initial?: string, sample = false) {
  const options = fixture(t);
  const { cwd, env } = options;
  const args = [...flags, "--now", NOW];
  function setup() {
    fs.mkdirSync(cwd);
    if (initial !== undefined) {
      fs.mkdirSync(join(cwd, "cfg"));
      fs.writeFileSync(join(cwd, FILE), initial, { mode: 0o640 });
    }
    if (sample) {
      const dir = join(cwd, env.CODEX_HOME, "sessions/2026/12/25");
      fs.mkdirSync(dir, { recursive: true });
      const primary = {
        used_percent: 99,
        window_minutes: 300,
        resets_at: "2026-12-25T15:00:00+00:00",
      };
      fs.writeFileSync(
        join(dir, "rollout-one.jsonl"),
        JSON.stringify({
          timestamp: NOW,
          payload: { type: "token_count", rate_limits: { primary } },
        }) + "\n",
      );
    }
  }
  setup();
  const py = spawnSync("python3", ["-B", ORCH, "probe", ...args], { cwd, env, encoding: "utf8" });
  assert.ifError(py.error);
  assert.equal(py.status, sample ? 4 : 0, py.stderr + py.stdout);
  const expected = tree(cwd);
  fs.rmSync(cwd, { recursive: true });
  setup();
  assert.deepEqual(runProbeCommand(args, options), {
    status: "handled",
    exitCode: py.status,
    stdout: py.stdout,
    stderr: py.stderr,
  });
  assert.deepEqual(tree(cwd), expected);
}

void test("init creates private assets in caller cwd", (t) => compare(t, ["--init"]));
void test("init retains existing assets and reports absent accounts", (t) =>
  compare(t, ["--init"], HOST));
void test("init seeds Codex from relative home", (t) => compare(t, ["--init"], undefined, true));
void test("scoped alias samples the configured pool", (t) =>
  compare(t, ["--provider", "local"], HOST, true));
void test("other harness alias is unknown", (t) =>
  compare(t, ["--provider", "bramble-account"], HOST));
void test("unknown pool with assets", (t) => compare(t, ["--provider", "unknown"], EMPTY));
void test("unconfigured built-in with assets", (t) => compare(t, ["--provider", "codex"], EMPTY));
void test("missing assets leave no lock or directory", (t) => compare(t, ["--provider", "codex"]));
void test("unknown provider without assets", (t) => compare(t, ["--provider", "unknown"]));

void test("discovery and unsupported live targets defer before creating any lock", (t) => {
  const options = fixture(t);
  const { cwd, env } = options;
  fs.mkdirSync(join(cwd, "cfg"), { recursive: true });
  fs.mkdirSync(join(env.HOME, ".claude"));
  fs.writeFileSync(join(cwd, FILE), HOST);
  const before = tree(env.HOME);
  for (const args of [
    ["--available", "codex:model"],
    ["--provider", "claude"],
    ["--init"],
    ["--provider", "antigravity"],
  ]) {
    assert.equal(runProbeCommand(args, options).status, "defer");
    assert.deepEqual(tree(env.HOME), before);
  }
});

void test("an unsafe permanent lock defers without changing it or creating assets", (t) => {
  const options = fixture(t);
  fs.mkdirSync(join(options.cwd, "cfg"), { recursive: true });
  const lock = join(options.cwd, FILE + ".lock.sqlite");
  fs.writeFileSync(lock, "fixture");
  fs.chmodSync(lock, 0o644);
  const before = tree(options.cwd);
  assert.equal(runProbeCommand(["--init"], options).status, "defer");
  assert.deepEqual(tree(options.cwd), before);
  assert.equal(fs.readFileSync(lock, "utf8"), "fixture");
});

void test("provider-specific relative Codex home", (t) =>
  compare(
    t,
    ["--provider", "codex"],
    EMPTY + "  - id: codex\n    probe: {kind: codex, codex_home: custom}\n",
  ));

void test("provider filter still clears expired locks on other scoped pools", (t) =>
  compare(
    t,
    ["--provider", "unknown"],
    HOST.replace(
      "  - id: codex",
      "    status: exhausted\n    exhausted_until: 2026-12-20T00:00:00+00:00\n  - id: codex",
    ),
  ));
