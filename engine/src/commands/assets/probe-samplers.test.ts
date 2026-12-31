import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";

import type { Env } from "./probe-live-args.ts";

const SCRIPTS = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const ISO = "2026-12-25T00:15:00+02:00";
const NOW = { ms: Date.parse(ISO), offsetMinutes: 120 };
const CONTEXT = { cacheDir: "", fresh: false, cacheTtl: 0 };
const FUTURE = "2026-12-25T03:00:00Z";
const EXPIRED = "2026-12-24T20:00:00Z";
const CATALOG = { models: [{ id: "canonical", name: "Model One", aliases: ["First"] }] };

const DRIVER = String.raw`
import json, subprocess, sys
sys.path.insert(0, sys.argv[1])
import orch_core as core
import orch_quota_probes as probes

op, iso, cfg, data, catalog = json.load(sys.stdin)
now = core.datetime.fromisoformat(iso)
if op == "codex":
    result, error = probes.probe_codex(core, cfg, now)
elif op == "parse":
    result, error = probes.parse_antigravity_usage(core, data, now, catalog, cfg.get("group", ""))
else:
    if op == "timeout":
        def timeout(args, **options):
            assert options["timeout"] == 20
            raise subprocess.TimeoutExpired(args, options["timeout"])
        probes.subprocess.run = timeout
    result, error = probes.probe_antigravity(core, cfg, now, catalog)
print(json.dumps({"ok": False, "error": error} if error else {"ok": True, "result": result}))
`;

function oracle(env: Env, op: string, cfg: object = {}, data?: unknown): unknown {
  const run = spawnSync("/usr/bin/env", ["python3", "-c", DRIVER, SCRIPTS], {
    env: { ...env, PATH: `${env.PATH}:/usr/bin:/bin`, PYTHONDONTWRITEBYTECODE: "1" },
    encoding: "utf8",
    input: JSON.stringify([op, ISO, cfg, data, CATALOG]),
  });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

function sandbox(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ao-probe-samplers-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { HOME: dir, CODEX_HOME: join(dir, "custom"), PATH: dir };
}

const record = (timestamp: string, rate_limits: object) =>
  JSON.stringify({ timestamp, payload: { type: "token_count", rate_limits } });
const window = (used_percent: unknown, window_minutes: unknown, resets_at?: unknown) => ({
  used_percent,
  window_minutes,
  resets_at,
});

function rollout(home: string, day: number, name: string, text: string, mtime = NOW.ms / 1000) {
  const dir = join(home, "sessions", "2026", "12", String(day));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `rollout-${name}.jsonl`);
  writeFileSync(path, text);
  utimesSync(path, mtime, mtime);
}

void test("Codex reports missing, empty, corrupt and expired-only rollouts", async (t) => {
  const env = sandbox(t);
  const { probeCodex } = await import("./probe-sampler-codex.ts");
  const compare = () => assert.deepEqual(probeCodex({}, NOW, CONTEXT, env), oracle(env, "codex"));
  compare();
  mkdirSync(join(env.CODEX_HOME, "sessions"), { recursive: true });
  compare();
  rollout(env.CODEX_HOME, 23, "empty", "");
  rollout(env.CODEX_HOME, 24, "corrupt", "token_count rate_limits {\n[]\nnull");
  compare();
  const old = record("2026-12-24T21:20:00Z", { primary: window(42, 300, FUTURE) });
  const reset = record("2026-12-24T22:00:00Z", { secondary: window(99, 10080, EXPIRED) });
  rollout(env.CODEX_HOME, 24, "reset", `${old}\n${reset}`);
  compare();
});

void test("Codex compares event time across UTC and local days and reads split UTF-8 lines", async (t) => {
  const env = sandbox(t);
  const { probeCodex } = await import("./probe-sampler-codex.ts");
  const cfg = { codex_home: "~/override" };
  const home = join(env.HOME, "override");
  const early = record("2026-12-24T21:45:00Z", { primary: window(99, 300) });
  const latest = record("2026-W52-4T22:12:02.123456Z", {
    primary: window("85.05", "300", Date.parse(FUTURE) / 1000),
    secondary: window(85.049, 10080, "2026W534T080000.123456+0200"),
  });
  rollout(home, 25, "local", early, NOW.ms / 1000 + 5);
  rollout(
    home,
    23,
    "utc",
    `${latest.slice(0, -1)},"padding":"${"é".repeat(45_001)}"}\n${"x".repeat(70_000)}\n{bad token_count rate_limits`,
  );
  assert.deepEqual(probeCodex(cfg, NOW, CONTEXT, env), oracle(env, "codex", cfg));
});

void test("Codex stops at the mtime cutoff and skips malformed windows", async (t) => {
  const env = sandbox(t);
  const { probeCodex } = await import("./probe-sampler-codex.ts");
  const bad = record("2026-12-24T22:14:59Z", {
    primary: window("0x64", 300),
    secondary: window(5, "1.2"),
  });
  const good = record("2026-12-24T22:14:00Z", {
    primary: window(1.25, 1440, "invalid reset"),
    secondary: window(1.25, null, "2026-12-26"),
  });
  rollout(env.CODEX_HOME, 24, "latest", `${good}\n${bad}\n`);
  rollout(
    env.CODEX_HOME,
    25,
    "stale",
    record(ISO, { primary: window(100, 60) }),
    NOW.ms / 1000 - 121,
  );
  assert.deepEqual(probeCodex({}, NOW, CONTEXT, env), oracle(env, "codex"));
});

const BUCKETS = [
  { remaining_fraction: 0.08, reset_time: "2026-W52-5T03:00:00.000001Z", window: " Five_Hour " },
  { remaining_fraction: 0, resets_at: FUTURE, window: "weekly" },
  { remaining_fraction: 0.9, window: "daily" },
  { remaining_fraction: 0.7, reset_time: EXPIRED },
  { remaining_fraction: 0.1, disabled: true },
  { remaining_fraction: false },
];

void test("Antigravity parses groups, aliases, unmatched models, filtering and reset-only groups", async (t) => {
  const env = sandbox(t);
  const { parseAntigravityUsage } = await import("./probe-sampler-antigravity.ts");
  const groups = [
    { name: "Plan A", models: [" Model One ", "First", "Other", "Other"], buckets: BUCKETS },
    {
      group: "Plan B",
      description: "Models Within This Group: First, New.\nNotes",
      buckets: [BUCKETS[3]],
    },
    { name: "Unusable", buckets: [{ remaining_fraction: "0.8" }] },
    { name: "Fallback", buckets: [{ remaining_fraction: 1.5 }] },
  ];
  for (const [data, filter] of [
    [{ command: { data: { groups } } }, ""],
    [{ groups: [], quotas: groups }, "pLaN B"],
    [groups, "fallback"],
    [{ command: { data: { groups: [] } }, groups }, ""],
    [{ groups: "bad" }, ""],
    [groups, "missing"],
  ] as const) {
    assert.deepEqual(
      parseAntigravityUsage(data, NOW, CATALOG, filter),
      oracle(env, "parse", { group: filter }, data),
    );
  }
});

function agy(env: ReturnType<typeof sandbox>, script: string) {
  writeFileSync(join(env.PATH, "agy"), `#!/bin/sh\n${script}\n`, { mode: 0o700 });
}

void test("Antigravity invokes agy with the account HOME and maps CLI failures", async (t) => {
  const env = sandbox(t);
  const { probeAntigravity } = await import("./probe-sampler-antigravity.ts");
  const cfg = { home: "~/account", group: "plan" };
  const opts = { env, catalog: CATALOG };
  const compare = () =>
    assert.deepEqual(probeAntigravity(cfg, NOW, CONTEXT, opts), oracle(env, "agy", cfg));
  compare();
  agy(
    env,
    `[ "$HOME" = '${env.HOME}/account' ] && [ "$*" = '-p /usage --output-format json' ] || exit 11
printf '%s' '${JSON.stringify({ groups: [{ name: "Plan", models: ["First"], buckets: BUCKETS }] })}'`,
  );
  compare();
  agy(env, "exit 7");
  compare();
  agy(env, "exit 0");
  compare();
  agy(env, "printf '%s' '{bad'");
  compare();
  assert.deepEqual(
    probeAntigravity(cfg, NOW, CONTEXT, {
      ...opts,
      run: (_command, _args, options) => {
        assert.equal(options.timeout, 20_000);
        return { status: null, stdout: "", error: { code: "ETIMEDOUT" } };
      },
    }),
    oracle(env, "timeout", cfg),
  );
});

void test("probe samples preserve Python's serialized field order", async (t) => {
  const env = sandbox(t);
  const { probeCodex } = await import("./probe-sampler-codex.ts");
  rollout(env.CODEX_HOME, 24, "ordered", record(ISO, { primary: window(77, 300, FUTURE) }));
  const got = probeCodex({}, NOW, CONTEXT, env);
  assert(got.ok);
  const keys = ["used_percent", "window", "resets_at", "observed_at"];
  assert.deepEqual(Object.keys(got.result.windows?.[0] ?? {}), keys);
  assert.deepEqual(Object.keys(got.result), [...keys, "windows"]);
});

void test("Antigravity ignores empty PATH entries even with an executable in CWD", (t) => {
  const env = sandbox(t);
  const cwd = join(env.HOME, "cwd");
  mkdirSync(cwd);
  agy({ ...env, PATH: cwd }, "exit 17");
  agy(env, "exit 23");
  const source = `
    import { probeAntigravity } from ${JSON.stringify(new URL("./probe-sampler-antigravity.ts", import.meta.url).href)};
    const now = ${JSON.stringify(NOW)};
    const context = ${JSON.stringify(CONTEXT)};
    for (const PATH of ["", ${JSON.stringify(`:${env.PATH}:`)}]) {
      console.log(JSON.stringify(probeAntigravity({}, now, context, { env: { PATH } })));
    }
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", source], {
    cwd,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const errors = result.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);
  assert.deepEqual(errors, [
    { ok: false, error: "unverified (agy CLI not installed)" },
    { ok: false, error: "unverified (agy exited 23)" },
  ]);
});

void test("Codex rejects timestamps and resets outside Python's UTC range", async (t) => {
  const env = sandbox(t);
  const { probeCodex } = await import("./probe-sampler-codex.ts");
  for (const ts of ["9999-12-31T23:59:59-02:00", "0001-01-01T00:00:00+02:00"]) {
    rollout(env.CODEX_HOME, 24, "event-overflow", record(ts, { primary: window(77, 300) }));
    rollout(env.CODEX_HOME, 24, "reset-overflow", record(ISO, { primary: window(77, 300, ts) }));
    assert.deepEqual(probeCodex({}, NOW, CONTEXT, env), oracle(env, "codex"));
  }
});
