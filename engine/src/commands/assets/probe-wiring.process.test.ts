import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { runLiveProbeCommand } from "./entry-probe-live.ts";
import * as assets from "./entry.ts";
import { nodeAssetsFileOps } from "./transaction.ts";

const ORCH = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-25T12:00:00+00:00";
const RESET = "2026-12-25T15:00:00+00:00";
const EMPTY = "version: 1\nproviders:\n";
const LIVE = EMPTY + "  - id: codex\n  - id: antigravity\n  - id: claude\n";

function fixture(t: TestContext, yaml = LIVE) {
  const home = fs.mkdtempSync(join(process.env.TMPDIR ?? "/var/tmp", "ao-probe-wiring-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = join(home, "assets.yaml");
  const ledger = join(home, "ledger.jsonl");
  fs.writeFileSync(file, yaml);
  const env = {
    HOME: home,
    PATH: home + ":/usr/bin:/bin",
    TMPDIR: home,
    TZ: "UTC",
    AO_NATIVE: "0",
    AO_LEDGER_CACHE: "0",
    AO_HOST_ID: "probe-test",
    AO_REQUIRE_ENGINE_SANDBOX: "1",
    CODEX_HOME: join(home, "cx"),
    CLAUDE_CONFIG_DIR: join(home, "cl"),
  };
  const args = ["--assets", file, "--now", NOW];
  return { home, file, ledger, env, args };
}

function seed({ home, env }: ReturnType<typeof fixture>) {
  const sessions = join(env.CODEX_HOME, "sessions/2026/12/25");
  fs.mkdirSync(sessions, { recursive: true });
  const primary = { used_percent: 99, window_minutes: 300, resets_at: RESET };
  fs.writeFileSync(
    join(sessions, "rollout-test.jsonl"),
    JSON.stringify({
      timestamp: NOW,
      payload: { type: "token_count", rate_limits: { primary } },
    }) + "\n",
  );
  const groups = [
    {
      name: "A",
      models: ["sample"],
      buckets: [{ remaining_fraction: 0.75, reset_time: RESET, window: "weekly" }],
    },
  ];
  fs.writeFileSync(join(home, "agy"), `#!/bin/sh\necho '${JSON.stringify({ groups })}'\n`, {
    mode: 0o700,
  });
  fs.mkdirSync(env.CLAUDE_CONFIG_DIR);
  fs.writeFileSync(join(env.CLAUDE_CONFIG_DIR, ".credentials.json"), '{"accessToken":"fixture"}');
  const key = createHash("sha256").update(env.CLAUDE_CONFIG_DIR).digest("hex").slice(0, 16);
  const window = { used_percent: 42, window: "5h", resets_at: RESET };
  fs.mkdirSync(join(home, "usage-cache"));
  fs.writeFileSync(
    join(home, "usage-cache", `claude-${key}.json`),
    JSON.stringify({
      fetched_at: Date.parse(NOW) / 1000,
      result: { ...window, windows: [window] },
    }),
  );
}

function oracle({ args, env }: ReturnType<typeof fixture>) {
  const py = spawnSync("python3", ["-I", "-B", ORCH, "probe", ...args], {
    env,
    encoding: "utf8",
    timeout: 5000,
  });
  assert.ifError(py.error);
  assert.equal(py.signal, null);
  return { status: "handled", exitCode: py.status, stdout: py.stdout, stderr: py.stderr };
}

function rows(path: string) {
  return fs
    .readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => {
      const row = JSON.parse(line) as Record<string, unknown>;
      assert.equal(typeof row.idempotency_key, "string");
      delete row.idempotency_key;
      return row;
    });
}

void test("default samplers and throttled ledger match two Python probe runs", (t) => {
  const py = fixture(t);
  const ts = fixture(t);
  seed(py);
  seed(ts);
  for (let i = 0; i < 2; i++) {
    const expected = oracle(py);
    assert.equal(expected.exitCode, 4, expected.stderr + expected.stdout);
    assert.deepEqual(
      rows(py.ledger).map((r) => r.provider),
      ["codex", "antigravity", "claude"],
    );
    const result = i === 0 ? runLiveProbeCommand(ts.args, ts) : assets.runProbeCommand(ts.args, ts);
    assert.deepEqual(result, expected);
    assert.deepEqual(fs.readFileSync(ts.file), fs.readFileSync(py.file));
    assert.deepEqual(rows(ts.ledger), rows(py.ledger));
  }
});

void test("command dispatches --capabilities with Python output and no writes", (t) => {
  const py = fixture(t, EMPTY);
  const ts = fixture(t, EMPTY);
  for (const f of [py, ts]) {
    f.args.push("--capabilities");
    const row = {
      event: "failure",
      ts: NOW,
      harness: "h",
      provider_instance: "a",
      field: "effort",
    };
    fs.writeFileSync(f.ledger, (JSON.stringify(row) + "\n").repeat(12));
  }
  const expected = oracle(py);
  assert.ok(expected.stdout.includes("advisory"));
  const before = snapshot(ts.home);
  assert.deepEqual(assets.runProbeCommand(ts.args, ts), expected);
  assert.deepEqual(snapshot(ts.home), before);
});

function snapshot(home: string) {
  return fs.readdirSync(home).map((name) => [name, fs.readFileSync(join(home, name))]);
}

void test("live capability targets and unsupported flags defer before either lock", (t) => {
  const ts = fixture(t);
  fs.writeFileSync(ts.ledger, "{}\n");
  const before = snapshot(ts.home);
  for (const flags of [["--capabilities"], ["--available", "missing"]]) {
    assert.equal(assets.runProbeCommand([...ts.args, ...flags], ts).status, "defer");
    assert.deepEqual(snapshot(ts.home), before);
  }
  assert.deepEqual(assets.runProbeCommand([...ts.args, "--ledger", ""], ts), {
    status: "handled",
    exitCode: 2,
    stdout: "",
    stderr: "error: invalid probe arguments\naction: correct the probe arguments and retry\n",
  });
  assert.deepEqual(snapshot(ts.home), before);
});

void test("unsupported quota history defers before committing live samples or taking locks", (t) => {
  const ts = fixture(t);
  seed(ts);
  fs.writeFileSync(ts.ledger, "{}\n");
  fs.writeFileSync(ts.ledger + ".rollup", "fixture\n");
  const names = fs.readdirSync(ts.home);
  assert.equal(assets.runProbeCommand(ts.args, ts).status, "defer");
  assert.equal(fs.readFileSync(ts.file, "utf8"), LIVE);
  assert.equal(fs.readFileSync(ts.ledger, "utf8"), "{}\n");
  assert.deepEqual(fs.readdirSync(ts.home), names);
});

const configured = (setting: string) => LIVE + "preferences:\n  ledger:\n    " + setting + "\n";

for (const setting of [
  "layout: split",
  "rotate_bytes: 100",
  "rotate_bytes: 0",
  "rotate_bytes: 2097152",
  "rotate_bytes: 2097152.0",
  "layout: single",
]) {
  void test(`live quota history checks ${setting} before locking`, (t) => {
    const yaml = configured(setting);
    const py = fixture(t, yaml);
    const ts = fixture(t, yaml);
    seed(py);
    seed(ts);
    const expected = oracle(py);
    assert.equal(expected.exitCode, 4, expected.stderr);
    const before = fs.readdirSync(ts.home);
    const result = assets.runProbeCommand(ts.args, ts);
    if (setting === "layout: single" || setting === "rotate_bytes: 2097152") {
      assert.deepEqual(result, expected);
      assert.deepEqual(rows(ts.ledger), rows(py.ledger));
    } else {
      assert.equal(result.status, "defer");
      assert.deepEqual(fs.readdirSync(ts.home), before);
      assert.equal(fs.readFileSync(ts.file, "utf8"), yaml);
    }
  });
}

for (const tsValue of ["2026-W52-5", NOW]) {
  void test(`quota history checks prior reading at ${tsValue} before updating assets`, (t) => {
    const py = fixture(t);
    const ts = fixture(t);
    const line =
      JSON.stringify({
        event: "quota-sample",
        provider: "codex",
        window: "5h",
        used_percent: 99,
        ts: tsValue,
        resets_at: "9999-12-31T23:59:59-05:00",
      }) + "\n";
    for (const f of [py, ts]) {
      seed(f);
      fs.writeFileSync(f.ledger, line);
    }
    const expected = oracle(py);
    assert.equal(expected.exitCode, 4, expected.stderr);
    const before = fs.readdirSync(ts.home);
    assert.equal(assets.runProbeCommand(ts.args, ts).status, "defer");
    assert.deepEqual(fs.readdirSync(ts.home), before);
    assert.equal(fs.readFileSync(ts.file, "utf8"), LIVE);
    assert.equal(fs.readFileSync(ts.ledger, "utf8"), line);
  });
}

void test("live command defers for a different working directory", (t) => {
  const ts = fixture(t);
  assert.equal(assets.runProbeCommand(ts.args, { env: ts.env, cwd: ts.home }).status, "defer");
  assert.deepEqual(fs.readdirSync(ts.home), ["assets.yaml"]);
});

for (const setting of ["layout: split", "rotate_bytes: 100"]) {
  void test(`locked assets recheck ${setting} before staging`, (t) => {
    const ts = fixture(t);
    seed(ts);
    const ops = nodeAssetsFileOps();
    let reads = 0;
    const result = assets.runProbeCommand(ts.args, {
      env: ts.env,
      ops: {
        readFile(path) {
          if (path === ts.file && ++reads === 2) fs.writeFileSync(path, configured(setting));
          return ops.readFile(path);
        },
      },
    });
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, 1);
    assert.equal(fs.readFileSync(ts.file, "utf8"), configured(setting));
    assert.equal(fs.existsSync(ts.ledger), false);
  });
}

void test("history changed after assets commit reports a rerun without deferring", (t) => {
  const ts = fixture(t);
  seed(ts);
  const result = assets.runProbeCommand(ts.args, {
    env: ts.env,
    hooks: { afterRename: () => fs.writeFileSync(ts.ledger + ".rollup", "fixture\n") },
  });
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 1);
  assert.ok(result.stdout.includes("assets saved but quota history changed; rerun"));
  assert.equal(fs.existsSync(ts.ledger), false);
});
