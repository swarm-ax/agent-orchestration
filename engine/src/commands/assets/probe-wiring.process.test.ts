import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import {
  runLiveProbeCommand,
  prepareAntigravity,
  probeCodex,
  type ProbeSamplers,
} from "./entry-probe-live.ts";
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
  const samplers: ProbeSamplers = {
    codex: (cfg, now, ctx) => probeCodex(cfg, now, ctx, env),
    antigravity: (cfg, now) =>
      prepareAntigravity(cfg, { cwd: home, env, catalog: undefined }).sample(now),
    claude: (cfg, now, ctx) =>
      assets.probeClaude(cfg, now, ctx, { env, request: () => assert.fail("unexpected request") }),
  };
  return { home, file, ledger, env, args, samplers };
}

function seedCodex({ env }: ReturnType<typeof fixture>) {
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
}

function seed(box: ReturnType<typeof fixture>) {
  seedCodex(box);
  const { home, env } = box;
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
    timeout: PROCESS_HANG_TIMEOUT_MS,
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

void test("injected samplers and throttled ledger match two Python probe runs", (t) => {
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
  fs.writeFileSync(join(ts.home, "unsupported"), "{}");
  const before = snapshot(ts.home);
  for (const flags of [["--capabilities"], ["--available", `@${join(ts.home, "unsupported")}`]]) {
    assert.equal(assets.runProbeCommand([...ts.args, ...flags], ts).status, "defer");
    assert.deepEqual(snapshot(ts.home), before);
  }
  const invalid = assets.runProbeCommand([...ts.args, "--ledger", ""], ts);
  assert.equal(invalid.status, "handled");
  assert.equal(invalid.exitCode, 1);
  assert.ok(invalid.stdout.startsWith("error: --ledger requires a non-empty path\n"));
  assert.equal(invalid.stderr, "");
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
    if (setting !== "layout: split" && setting !== "rotate_bytes: 2097152.0") {
      assert.deepEqual(result, expected);
      assert.deepEqual(rows(ts.ledger), rows(py.ledger));
    } else {
      assert.equal(result.status, "defer");
      assert.deepEqual(fs.readdirSync(ts.home), before);
      assert.equal(fs.readFileSync(ts.file, "utf8"), yaml);
    }
  });
}

for (const tsValue of ["2026-W52-5T12Z", NOW]) {
  void test(`quota history checks prior reading at ${tsValue} before updating assets`, (t) => {
    const py = fixture(t, CODEX_ONLY);
    const ts = fixture(t, CODEX_ONLY);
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
    assert.equal(fs.readFileSync(ts.file, "utf8"), CODEX_ONLY);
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
      samplers: ts.samplers,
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
    samplers: ts.samplers,
    hooks: { afterRename: () => fs.writeFileSync(ts.ledger + ".rollup", "fixture\n") },
  });
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 1);
  assert.ok(result.stdout.includes("assets saved but quota history changed; rerun"));
  assert.equal(fs.existsSync(ts.ledger), false);
});

// P21 fixture contract:
// Answered: default fixed-clock probes save assets and print the skip note only with samples.
// Explicit ledger, assets, or assets environment override retain the history write.
// Unsaved probes print the no-assets note without a history note or persistent writes.
// Answered without effects: invalid assets group values still refuse before sampling or locking.
// Never on a skipped call: inspect or lock quota history, create a ledger, or lose the assets update.
const DEFAULT_ASSETS = ".config/agent-orchestration/assets.yaml";
const SKIP_NOTE =
  "note: ledger write skipped with --now and no explicit ledger location; to record it, rerun with --ledger <ledger.jsonl>";
const CODEX_ONLY = EMPTY + "  - id: codex\n";
const DEFAULT_LEDGER = ".config/agent-orchestration/ledger.jsonl";

function inventory(home: string) {
  return fs
    .readdirSync(home, { recursive: true, encoding: "utf8" })
    .sort((left, right) => left.localeCompare(right))
    .map((name) => {
      const path = join(home, name);
      const stat = fs.lstatSync(path);
      const mode = stat.mode & 0o777;
      if (stat.isDirectory()) return { name, mode, directory: true };
      if (name === DEFAULT_LEDGER || name === "explicit.jsonl")
        return { name, mode, rows: rows(path) };
      const bytes = fs.readFileSync(path);
      // SQLite records the library version at bytes 96–99. Compare every other byte.
      if (
        name.endsWith(".lock.sqlite") &&
        bytes.subarray(0, 16).toString() === "SQLite format 3\0"
      ) {
        assert.ok(bytes.readUInt32BE(96) >= 3_000_000);
        bytes.fill(0, 96, 100);
      }
      return { name, mode, digest: createHash("sha256").update(bytes).digest("hex") };
    });
}

type HistoryCase = {
  name: string;
  skips?: boolean;
  env?: string;
  blockedLedger?: boolean;
  flag?: string;
  path?: string;
  yaml?: string;
  unchanged?: boolean;
  missing?: boolean;
  init?: boolean;
  repair?: boolean;
};

const historyCases: readonly HistoryCase[] = [
  { name: "default location", skips: true },
  { name: "empty assets override", env: "", skips: true },
  { name: "writer preferences and unusable ledger", blockedLedger: true, skips: true },
  { name: "explicit ledger", flag: "--ledger", path: "explicit.jsonl" },
  { name: "explicit assets", flag: "--assets", path: DEFAULT_ASSETS },
  { name: "assets environment override", env: DEFAULT_ASSETS },
  { name: "no samples", yaml: EMPTY, unchanged: true },
  { name: "unsaved", missing: true, unchanged: true },
  { name: "init at the default location", missing: true, init: true, skips: true },
  {
    name: "invalid group repair",
    yaml: CODEX_ONLY + "    groups:\n      - name: g\n        used_percent: bad\n",
    repair: true,
  },
];

for (const route of historyCases) {
  void test(`fixed-clock history policy differential: ${route.name}`, (t) => {
    const start = fixture(t, route.yaml ?? CODEX_ONLY);
    // Copy only the synthetic Codex rollout. No provider subprocess, credentials, or usage cache.
    seedCodex(start);
    const configDir = join(start.home, ".config/agent-orchestration");
    fs.mkdirSync(configDir, { recursive: true });
    if (route.blockedLedger === true) {
      fs.appendFileSync(
        start.file,
        "preferences:\n  ledger:\n    layout: split\n    rotate_bytes: 100\n",
      );
      fs.writeFileSync(join(start.home, DEFAULT_LEDGER + ".write.lock.sqlite"), "unusable lock");
    }
    if (route.missing === true) fs.unlinkSync(start.file);
    else fs.renameSync(start.file, join(start.home, DEFAULT_ASSETS));

    function copy() {
      const box = fixture(t);
      fs.unlinkSync(box.file);
      fs.cpSync(start.home, box.home, { recursive: true });
      // Apply the same replacement event to each copy before entering the engine.
      if (route.blockedLedger === true) fs.mkdirSync(join(box.home, DEFAULT_LEDGER));
      const path = route.path === undefined ? undefined : join(box.home, route.path);
      const args = [
        "--now=2000-01-01",
        "--n",
        NOW,
        ...(route.init === true ? ["--init"] : []),
        ...(route.flag === undefined
          ? []
          : [route.flag, path ?? assert.fail("explicit option requires a path")]),
      ];
      const env = {
        ...box.env,
        ...(route.env === undefined
          ? {}
          : {
              AGENT_ORCHESTRATION_ASSETS: route.env === "" ? "" : join(box.home, route.env),
            }),
      };
      return { ...box, args, env };
    }

    const py = copy();
    const ts = copy();
    const before = inventory(start.home);
    const expected = oracle(py);
    const actual = assets.runProbeCommand(ts.args, ts);
    if (route.repair === true) {
      assert.deepEqual(actual, {
        ...expected,
        stdout: expected.stdout.replaceAll(py.home, ts.home),
      });
      assert.equal(expected.exitCode, 1);
      assert.ok(expected.stdout.includes("action: correct the listed provider group fields"));
      const pyFiles = inventory(py.home);
      // Python's ensure_assets takes the assets lock before validating provider groups.
      const lock = DEFAULT_ASSETS + ".lock.sqlite";
      assert.equal(pyFiles.filter(({ name }) => name === lock).length, 1);
      assert.deepEqual(
        pyFiles.filter(({ name }) => name !== lock),
        before,
      );
      assert.deepEqual(inventory(ts.home), before);
      return;
    }
    const stdout = expected.stdout.replaceAll(py.home, "<HOME>");
    assert.deepEqual(actual, { ...expected, stdout: stdout.replaceAll("<HOME>", ts.home) });
    assert.deepEqual(inventory(ts.home), inventory(py.home));
    assert.equal(stdout.includes(SKIP_NOTE), route.skips === true);
    if (route.skips === true) assert.ok(stdout.startsWith(SKIP_NOTE + "\n"));
    const ledger = join(ts.home, route.flag === "--ledger" ? "explicit.jsonl" : DEFAULT_LEDGER);
    if (route.blockedLedger === true) {
      assert.ok(fs.statSync(ledger).isDirectory());
      assert.equal(fs.readFileSync(ledger + ".write.lock.sqlite", "utf8"), "unusable lock");
    } else if (route.skips === true || route.unchanged === true) {
      assert.equal(fs.existsSync(ledger), false);
      assert.equal(fs.existsSync(ledger + ".write.lock.sqlite"), false);
    } else {
      assert.equal(rows(ledger).length, 1);
    }
    if (route.unchanged !== true)
      assert.ok(
        fs.readFileSync(join(ts.home, DEFAULT_ASSETS), "utf8").includes("used_percent: 99"),
      );
    if (route.missing === true && route.init !== true) assert.deepEqual(inventory(ts.home), before);
  });
}

void test("week clock controls history age but assets and rows display whole seconds", (t) => {
  const py = fixture(t);
  const ts = fixture(t);
  for (const box of [py, ts]) {
    seed(box);
    box.args.push("--n=2026-W52-5T12:00:30.000002+00:00:30", "--ex=100");
    fs.writeFileSync(
      box.ledger,
      JSON.stringify({
        event: "quota-sample",
        provider: "codex",
        window: "5h",
        used_percent: 99,
        ts: "2026W525T120000.000001Z",
        resets_at: RESET,
        idempotency_key: "prior",
      }) + "\n",
    );
  }
  const expected = oracle(py);
  assert.equal(expected.exitCode, 3, expected.stderr);
  assert.deepEqual(assets.runProbeCommand(ts.args, ts), expected);
  assert.deepEqual(fs.readFileSync(ts.file), fs.readFileSync(py.file));
  assert.deepEqual(rows(ts.ledger), rows(py.ledger));
});

void test("unsupported zone defers before assets, locks and sampler calls", (t) => {
  const box = fixture(t);
  let calls = 0;
  const result = runLiveProbeCommand(box.args, {
    env: { ...box.env, TZDIR: box.home },
    ops: {
      readFile() {
        calls++;
        return undefined;
      },
    },
    samplers: {
      codex() {
        calls++;
        return { ok: false, error: "unverified" };
      },
    },
  });
  assert.equal(result.status, "defer");
  assert.equal(calls, 0);
  assert.deepEqual(fs.readdirSync(box.home), ["assets.yaml"]);
});
