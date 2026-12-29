import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { runLiveProbeCommand } from "./probe-live.ts";

const ORCH = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const PROBE = new URL("./probe.ts", import.meta.url).href;
const NOW = "2026-12-25T12:00:00Z";
const EMPTY = "version: 1\nproviders:\n";
const GRANTS = `preferences:
  approved_emergency: # emergency grants
    - {target: "work:*", until: 2026-12-25T07:00-05:00}
    - {target: invalid-target, until: 2026-12-24T12:00:00Z}
    - {target: "work:*", until: 2027-01-01}
    - {target: "work:*", until: 2026-12-24T12:00:00}
    - {target: "work:*", until: 2026-12-24T12:00:00Z, when: {risk: [unknown]}}
  approved_fast: [{target: work, until: 2026-12-25T12:00:00Z, tier: ultrafast}]
  low_threshold: 84
`;
const LEDGER =
  '{"event":"dispatch-check","ts":"2026-12-25T10:00:00Z","provider":"work","result":"ok"}\n';
const DRIVER = `
const { runProbeCommand } = await import(${JSON.stringify(PROBE)});
const result = runProbeCommand(process.argv.slice(1));
if (result.status === "defer") {
  console.error(result.reason);
  process.exitCode = 75;
} else {
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
}
`;

function fixture(
  t: TestContext,
  yaml: string,
  extras: Readonly<Record<string, string | Buffer>> = {},
) {
  const cwd = fs.mkdtempSync(join(tmpdir(), "ao-probe3-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  for (const [name, contents] of Object.entries({
    "assets.yaml": yaml,
    "ledger.jsonl": LEDGER,
    ...extras,
  })) {
    const path = join(cwd, name);
    fs.mkdirSync(dirname(path), { recursive: true });
    fs.writeFileSync(path, contents, { mode: 0o600 });
  }
  return {
    cwd,
    env: {
      AO_ENGINE: "python",
      AO_HOST_ID: "probe-test",
      AO_LEDGER_CACHE: "0",
      AO_NATIVE: "0",
      AO_REQUIRE_ENGINE_SANDBOX: "1",
      HOME: cwd,
      TMPDIR: cwd,
      PATH: "/usr/bin:/bin",
      TZ: "UTC",
      AGENT_ORCHESTRATION_HARNESS: "t3",
    },
    encoding: "utf8" as const,
    timeout: 15_000,
  };
}

function parity(
  t: TestContext,
  yaml: string,
  flags: readonly string[],
  match: RegExp,
  extras?: Readonly<Record<string, string | Buffer>>,
): string {
  const args = ["--assets", "assets.yaml", "--ledger", "ledger.jsonl", "--now", NOW, ...flags];
  const py = fixture(t, yaml, extras);
  const ts = fixture(t, yaml, extras);
  const oracle = spawnSync("python3", ["-I", "-B", ORCH, "probe", ...args], py);
  const engine = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", "-e", DRIVER, "--", ...args],
    ts,
  );
  assert.ifError(oracle.error);
  assert.ifError(engine.error);
  assert.equal(oracle.status, 0, oracle.stderr);
  assert.match(oracle.stdout, match);
  assert.equal(engine.status, oracle.status, engine.stderr);
  assert.equal(engine.stdout, oracle.stdout);
  assert.equal(engine.stderr, oracle.stderr);
  for (const filename of ["assets.yaml", "ledger.jsonl"])
    assert.deepEqual(
      fs.readFileSync(join(ts.cwd, filename)),
      fs.readFileSync(join(py.cwd, filename)),
    );
  return fs.readFileSync(join(ts.cwd, "assets.yaml"), "utf8");
}

void test("live probe expires validated deadlines before announcing cleared lockouts", (t) => {
  const providers =
    "  - id: work\n    status: exhausted\n    exhausted_until: 2026-12-24T00:00:00Z\n";
  parity(
    t,
    EMPTY + providers + GRANTS,
    [],
    pythonRegex(String.raw`expired approval: approved_fast work.*\nwork: expired lockout`),
  );
});

void test("live probe expires approvals while sampling Codex and throttling an unchanged ledger row", (t) => {
  const reset = "2026-12-25T15:00:00+00:00";
  const rate = { used_percent: 42, window_minutes: 300, resets_at: reset };
  const rollout = {
    timestamp: NOW,
    payload: { type: "token_count", rate_limits: { primary: rate } },
  };
  const sample = {
    event: "quota-sample",
    ts: "2026-12-25T11:59:00+00:00",
    provider: "codex",
    window: "5h",
    used_percent: 42,
    resets_at: reset,
  };
  const run = (grants: string) =>
    parity(
      t,
      EMPTY + "  - id: codex\n" + grants,
      [],
      pythonRegex(String.raw`probed 1 provider\(s\) \(1 ok\)`),
      {
        ".codex/sessions/2026/12/25/rollout-test.jsonl": JSON.stringify(rollout) + "\n",
        "ledger.jsonl": LEDGER + JSON.stringify(sample) + "\n",
      },
    );
  run(GRANTS);
  const saved = run(GRANTS.replace(NOW, "next-reset, bound: []"));
  assert.ok(saved.includes("next-reset, bound: []"), saved);
  assert.ok(saved.includes("used_percent: 42"), saved);
});

void test("capability probe rewrites inline approvals and initializes the provider heading", (t) => {
  parity(
    t,
    "version: 1\npreferences: {approved_fast: [{target: work, until: 2026-12-24T12:00:00Z}], low_threshold: 84} # keep\n",
    ["--capabilities"],
    pythonRegex(String.raw`expired approval: approved_fast work.*\naction: no provider was probed`),
  );
});

void test("capability probe stamps undated follow-ups after refreshing approvals", (t) => {
  parity(
    t,
    EMPTY + GRANTS + "followups:\n  - {kind: review, ref: work, needs: any}\n",
    ["--capabilities", "--full"],
    pythonRegex("expired approval: approved_fast work"),
  );
});

function snapshot(root: string) {
  return fs
    .readdirSync(root, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      const path = join(root, name);
      const stat = fs.lstatSync(path, { bigint: true });
      return [
        name,
        stat.mode,
        stat.ino,
        stat.mtimeNs,
        stat.isFile() ? fs.readFileSync(path) : null,
      ];
    });
}

void test("reset binding matches Python and unsupported writes defer without touching state", (t) => {
  for (const { yaml, flags } of [
    { yaml: EMPTY + GRANTS.replace("2026-12-25T12:00:00Z", "next-reset"), flags: [] },
    {
      yaml: EMPTY + GRANTS.replace("2026-12-25T12:00:00Z", '"reset:week"'),
      flags: ["--capabilities"],
    },
    {
      yaml:
        EMPTY +
        "  - {id: work, resets_at: 2026-12-25T15:00:00+00:00}\n" +
        GRANTS.replace("2026-12-25T12:00:00Z", "next-reset"),
      flags: [],
    },
    {
      yaml:
        EMPTY +
        "  - {id: work, window: 5h, resets_at: 2026-12-25T15:00:00+00:00}\n" +
        GRANTS.replace("2026-12-25T12:00:00Z", '"reset:5h"'),
      flags: [],
    },
  ])
    parity(t, yaml, flags, pythonRegex("action:"));
  const future = "2600-12-25T12:00:00Z";
  const saved = parity(
    t,
    EMPTY + GRANTS.replace(NOW, future),
    ["--capabilities"],
    pythonRegex("expired approval: approved_emergency"),
  );
  assert.ok(saved.includes(future), saved);
  assert.ok(!saved.includes("2026-12-25T07:00-05:00"), saved);
  const cases = [
    { yaml: EMPTY + GRANTS.replace("2026-12-25T12:00:00Z", '"20261225T120000+0000"'), flags: [] },
    { yaml: EMPTY + GRANTS.replace(NOW, '"2026-12-25T12:00:00+00"'), flags: ["--capabilities"] },
    {
      yaml: EMPTY + GRANTS,
      flags: ["--capabilities"],
      extras: { "assets.yaml.lock.sqlite-wal": "unsafe" },
    },
    { yaml: EMPTY + GRANTS, flags: [], extras: { "assets.yaml.lock.sqlite-wal": "unsafe" } },
    {
      yaml: EMPTY + GRANTS + "followups:\n  - {ref: work, after: later}\n",
      flags: ["--capabilities"],
    },
  ];
  for (const [index, { yaml, flags, extras }] of cases.entries()) {
    const dir = fixture(t, yaml, extras);
    if (extras && "assets.yaml.lock.sqlite-wal" in extras)
      fs.chmodSync(join(dir.cwd, "assets.yaml.lock.sqlite-wal"), 0o400);
    const before = snapshot(dir.cwd);
    const args = ["--assets", "assets.yaml", "--now", NOW, ...flags];
    const result = spawnSync(process.execPath, ["-e", DRIVER, "--", ...args], dir);
    assert.ifError(result.error);
    assert.equal(result.status, 75, `case ${index}: ${result.stdout}${result.stderr}`);
    assert.deepEqual(snapshot(dir.cwd), before);
  }
  // Invalid UTF-8 in ledger.jsonl is recoverable under P17: expiry saves first and read advisory emits once.
  const corrupt = fixture(t, EMPTY + GRANTS, { "ledger.jsonl": Buffer.from([0xff]) });
  const corruptArgs = ["--assets", "assets.yaml", "--now", NOW, "--capabilities"];
  const corruptResult = spawnSync(process.execPath, ["-e", DRIVER, "--", ...corruptArgs], corrupt);
  assert.ifError(corruptResult.error);
  assert.equal(corruptResult.status, 0, corruptResult.stdout + corruptResult.stderr);
  assert.ok(
    corruptResult.stdout.includes("expired approval: approved_emergency"),
    corruptResult.stdout,
  );
  assert.ok(corruptResult.stdout.includes("expired approval: approved_fast"), corruptResult.stdout);
  const advisory = "advisory: restore read access to the ledger and rerun probe --capabilities";
  assert.equal(corruptResult.stdout.split(advisory).length - 1, 1, corruptResult.stdout);
  assert.deepEqual(fs.readFileSync(join(corrupt.cwd, "ledger.jsonl")), Buffer.from([0xff]));
  assert.ok(
    fs.readFileSync(join(corrupt.cwd, "assets.yaml"), "utf8").includes("approved_fast: []"),
  );
  parity(t, EMPTY + GRANTS, ["--capabilities"], pythonRegex(advisory), {
    "ledger.jsonl": Buffer.from([0xff]),
  });
});

void test("live probe decides unsupported approvals before calling a sampler", (t) => {
  const yaml = EMPTY + "  - id: codex\n" + GRANTS.replace(NOW, '"2026-12-25T12:00:00.1Z"');
  const { cwd, env } = fixture(t, yaml);
  const before = snapshot(cwd);
  let sampled = false;
  const result = runLiveProbeCommand(
    ["--assets", "assets.yaml", "--provider", "codex", "--now", NOW],
    {
      cwd,
      env,
      samplers: {
        codex: () => {
          sampled = true;
          return { ok: false, error: "unexpected sampling" };
        },
      },
    },
  );
  assert.equal(sampled, false);
  assert.equal(result.status, "defer");
  assert.deepEqual(snapshot(cwd), before);
});

void test("retired split storage refuses without committing expired grants", (t) => {
  const dir = fixture(t, EMPTY + GRANTS + "  ledger: {layout: split}\n");
  const before = snapshot(dir.cwd);
  const result = spawnSync(
    process.execPath,
    ["-e", DRIVER, "--", "--assets", "assets.yaml", "--now", NOW, "--capabilities"],
    dir,
  );
  assert.equal(result.status, 1);
  assert.ok(result.stdout.includes("set preferences.ledger.layout to single"));
  assert.deepEqual(snapshot(dir.cwd), before);
});

void test("capabilities defers before normalizing a non-directory assets path", (t) => {
  for (const [offers, code] of [
    [[], 0],
    [["--available", "work:m"], 1],
  ] as const) {
    const py = fixture(t, EMPTY + GRANTS);
    const ts = fixture(t, EMPTY + GRANTS);
    const args = ["--capabilities", "--assets", "assets.yaml/.", "--now", NOW, ...offers];
    const initial = snapshot(ts.cwd);
    const expected = spawnSync("python3", ["-I", "-B", ORCH, "probe", ...args], py);
    assert.ifError(expected.error);
    assert.equal(expected.status, code, expected.stdout + expected.stderr);
    assert.deepEqual(fs.readFileSync(join(py.cwd, "assets.yaml"), "utf8"), EMPTY + GRANTS);
    const actual = spawnSync(process.execPath, ["-e", DRIVER, "--", ...args], ts);
    assert.ifError(actual.error);
    assert.equal(actual.status, 75, actual.stdout + actual.stderr);
    assert.deepEqual(snapshot(ts.cwd), initial);
  }
});
