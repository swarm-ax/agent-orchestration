import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { runProbeCommand } from "./probe.ts";

// Route                      Answered                         Defer unchanged                    Must never happen
// Host, discovery omitted    Asset readiness notices, holds   Unreadable applicable pause state   Stamp from the listing
// Harness, no offers         No follow-up report              Unsupported follow-up layout        Read a pause for no offers
// Explicit offers            Scoped due lines and holds       Invalid/conflicting target          Sample from the listing
// Legacy plan Items table    Hold by the original item ID     Unreadable pause record/snapshot     Skip a hold
// Live/capability refresh    Observe undated rows once        Unsupported observation layout      Lock or sample before admission
// Concurrent refresh         Merge latest rows under lock     Native retry on invalidated input   Stamp a dated row or replay a sample

const ORCH = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const NOW = "2026-12-25T12:00:00+00:00";
const BASE = `version: 1
updated: old  # keep this comment
providers:
  - id: manual
    family: openai
    status: ok
    aliases: {t3: [local]}
  - id: hidden
    family: openai
`;
const OVERLAY = "harnesses:\n  t3: {providers: {manual: {service_tier: default}}} # keep scope\n";
const CATALOG = `models:
  - id: fixture-model
    family: openai
    cost: normal
    rating: rated
    scores: {medium: 55}
`;
const DATED = '  - {kind: review, ref: work, needs: any, recorded_at: "2026-12-24T00:00:00Z"}\n';
const LEGACY_PLAN = `# Project

## Current state
<!-- orch:paused {"item owner-id": "waiting"} -->

| Item | What | State | Needs owner | Ref |
| --- | --- | --- | --- | --- |
| owner-id | First item | pending | no | work |
`;

function seed(t: TestContext, assets: string, files: Readonly<Record<string, string>>) {
  const home = mkdtempSync(join(tmpdir(), "probe-followups-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const [name, body] of Object.entries({ "assets.yaml": assets, ...files })) {
    const path = join(home, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body, { mode: 0o600 });
  }
  return home;
}

const args = (home: string, flags: readonly string[]) => [
  "--assets",
  join(home, "assets.yaml"),
  "--now",
  NOW,
  ...(flags.includes("--capabilities") ? [] : ["--catalog", join(home, "catalog.yaml")]),
  ...flags,
];
const env = (home: string, harness: string | undefined) => ({
  HOME: home,
  TMPDIR: home,
  PATH: "/usr/bin:/bin",
  AGENT_ORCHESTRATION_HARNESS: harness,
  AO_NATIVE: "0",
  AO_ENGINE: "python",
  AO_LEDGER_CACHE: "0",
  TZ: "UTC",
});
const layout = (home: string) =>
  readdirSync(home, { recursive: true, encoding: "utf8" }).sort((a, b) => a.localeCompare(b));
const readAssets = (home: string) => readFileSync(join(home, "assets.yaml"), "utf8");

function compare(
  t: TestContext,
  assets: string,
  flags: readonly string[],
  harness: string | undefined,
  extra: Readonly<Record<string, string>> = {},
  repeats = 1,
) {
  const files = { "catalog.yaml": CATALOG, ...extra };
  const py = seed(t, assets, files);
  const ts = seed(t, assets, files);
  const samplers = { codex: () => assert.fail("the follow-up listing invoked a sampler") };
  let stdout = "";
  let writes = 0;
  for (let i = 0; i < repeats; i++) {
    const oracle = spawnSync("python3", ["-I", "-B", ORCH, "probe", ...args(py, flags)], {
      cwd: py,
      env: env(py, harness),
      encoding: "utf8",
    });
    assert.ifError(oracle.error);
    assert.equal(oracle.status, 0, oracle.stdout + oracle.stderr);
    const native = runProbeCommand(args(ts, flags), {
      env: env(ts, harness),
      ...(flags.includes("@offers.txt") ? { cwd: ts } : {}),
      samplers,
      hooks: { afterRename: () => writes++ },
    });
    assert.deepEqual(native, {
      status: "handled",
      exitCode: oracle.status,
      stdout: oracle.stdout.replaceAll(py, ts),
      stderr: oracle.stderr.replaceAll(py, ts),
    });
    assert.equal(readAssets(ts), readAssets(py));
    assert.deepEqual(layout(ts), layout(py));
    stdout = oracle.stdout;
  }
  for (const [name, text] of Object.entries(files)) {
    assert.equal(readFileSync(join(ts, name), "utf8"), text);
  }
  return { stdout, writes, assets: readAssets(ts) };
}

void test("host probe reports usable asset follow-ups and the hold on a legacy row", (t) => {
  const assets = BASE + "followups:\n" + DATED + DATED.replace("ref: work", "ref: next");
  const got = compare(t, assets, [], undefined, { "plans/project.md": LEGACY_PLAN });
  assert.ok(
    got.stdout.includes(
      "followup pending: needs any — [review] next (usable in assets via manual, hidden; pass --available to check this harness)",
    ),
  );
  assert.ok(got.stdout.endsWith("action: hold item project/owner-id until the owner resumes it\n"));
  assert.equal(got.assets, assets);
  assert.equal(got.writes, 0);
});

for (const full of [false, true]) {
  void test(`explicit offers preserve hold identity and scoped readiness (full=${full})`, (t) => {
    const assets =
      BASE + OVERLAY + "followups:\n" + DATED + DATED.replace("ref: work", "ref: next");
    const offered = "local:fixture-model,hidden:fixture-model";
    const offers = ["--available", full ? "@offers.txt" : offered];
    const got = compare(t, assets, full ? [...offers, "--full"] : offers, "t3", {
      "plans/project.md": LEGACY_PLAN,
      "offers.txt": offered + "\n",
    });
    assert.ok(got.stdout.includes(full ? "usable via local)" : "via local: next"));
    assert.ok(
      got.stdout.endsWith(
        "action: hold item project/owner-id until the owner resumes it; no provider was probed; run select to apply them; 1 follow-up(s) due above\n",
      ),
    );
    assert.equal(got.assets, assets);
    assert.equal(got.writes, 0);
  });
}

void test("expired and future follow-ups do not consult unreadable plans", (t) => {
  const expired = DATED.replace("2026-12-24", "2026-12-01");
  const future = '  - {kind: resume, ref: next, needs: any, after: "2027-01-04T00:00:00Z"}\n';
  const assets = BASE + "followups:\n" + expired + future;
  const got = compare(t, assets, ["--available", "local:fixture-model"], "t3", {
    plans: "not a directory",
  });
  assert.equal(got.stdout, "action: no provider was probed; run select to apply them\n");
  assert.equal(got.writes, 0);
});

void test("expiry uses the newest recognized date and the exact seven-day boundary", (t) => {
  const assets =
    BASE +
    `followups:
  - {ref: just-expired, needs: any, recorded_at: "2026-12-18T11:59:59.999999Z"}
  - {ref: still-current, needs: any, recorded_at: "2026-12-01", seen_at: "20261218T120000Z"}
`;
  const got = compare(t, assets, ["--available", "local:fixture-model"], "t3");
  assert.ok(got.stdout.includes("via local: still-current\n"));
  assert.equal(got.stdout.includes("just-expired"), false);
  assert.equal(got.writes, 0);
});

for (const [harness, flags] of [
  ["t3", []],
  [undefined, ["--available="]],
  ["t3", ["--available", "hidden:fixture-model"]],
] as const) {
  void test(`skipped follow-up listing leaves pause state alone (${harness ?? "host"} ${flags.join(" ")})`, (t) => {
    const assets = BASE + OVERLAY + "followups:\n" + DATED;
    const got = compare(t, assets, flags, harness, { plans: "not a directory" });
    assert.equal(got.stdout, "action: no provider was probed; run select to apply them\n");
    assert.equal(got.writes, 0);
  });
}

void test("a pause record corrupted during an external sample produces a native retry", (t) => {
  const assets =
    BASE.replace("    status: ok", "    probe: {kind: antigravity}\n    status: ok") +
    "followups:\n" +
    DATED;
  const ts = seed(t, assets, { "catalog.yaml": CATALOG, "plans/project.md": LEGACY_PLAN });
  const before = layout(ts);
  const path = join(ts, "plans/project.md");
  const broken = LEGACY_PLAN.replace('{"item owner-id": "waiting"}', "{");
  const argv = args(ts, ["--available", "local:fixture-model"]);
  let calls = 0;
  const got = runProbeCommand(argv, {
    env: env(ts, "t3"),
    samplers: {
      antigravity: () => {
        calls++;
        writeFileSync(path, broken);
        return { ok: false, error: "unverified (fixture)" };
      },
    },
  });
  assert.deepEqual(got, {
    status: "handled",
    exitCode: 1,
    stdout: `action: follow-up report unavailable; check plans and rerun orch.py probe ${argv.join(" ")}\n`,
    stderr: "",
  });
  assert.equal(calls, 1);
  assert.equal(readAssets(ts), assets);
  assert.equal(readFileSync(path, "utf8"), broken);
  assert.deepEqual(
    layout(ts),
    [...before, "assets.yaml.lock.sqlite"].sort((a, b) => a.localeCompare(b)),
  );
});

for (const capabilities of [false, true]) {
  void test(`refresh observes missing dates and preserves comments and the scope (capabilities=${capabilities})`, (t) => {
    const body =
      BASE +
      OVERLAY +
      `followups: # keep heading
  # keep section note
  - kind: review  # keep row comment
    ref: first
    needs: any
    seen_at: null # keep stamp comment
  - {kind: review, ref: next, needs: any, after: ""}
  - {kind: review, ref: dated, needs: any, recorded_at: "2026-W52-4"}
`;
    const flags = [...(capabilities ? ["--capabilities"] : []), "--available="];
    const got = compare(t, body, flags, "t3", {}, 2);
    assert.equal(got.writes, 1);
    assert.equal(got.assets.split(`seen_at: ${NOW}`).length - 1, 2);
    assert.ok(got.assets.includes("# keep stamp comment"));
    assert.ok(got.assets.includes("2026-W52-4"));
  });
}

for (const [label, body, files] of [
  ["unreadable plans directory", "followups:\n" + DATED, { plans: "not a directory" }],
  [
    "invalid pause marker",
    "followups:\n" + DATED,
    { "plans/project.md": LEGACY_PLAN.replace('{"item owner-id": "waiting"}', "{") },
  ],
  [
    "unreadable thread snapshot",
    "followups:\n" + DATED.replace("ref: work", "ref: other"),
    { "plans/project.md": LEGACY_PLAN, "plans/project.threads.json": "{" },
  ],
  ["legacy multiline flow", "followups: [{kind: review,\n  ref: old, needs: any}]\n", {}],
  [
    "unhashable commented row key",
    "followups:\n  - kind: [review] # comment\n    ref: work\n    needs: any\n",
    {},
  ],
] as const) {
  void test(`unmodelled ${label} defers before sampling, locking or writing`, (t) => {
    const assets =
      BASE.replace("    family: openai", "    probe: {kind: codex}\n    family: openai") + body;
    const ts = seed(t, assets, { "catalog.yaml": CATALOG, ...files });
    const before = layout(ts);
    let calls = 0;
    const got = runProbeCommand(args(ts, ["--available", "local:fixture-model"]), {
      env: env(ts, "t3"),
      samplers: {
        codex: () => {
          calls++;
          return { ok: false, error: "unverified (fixture)" };
        },
      },
    });
    assert.equal(got.status, "defer", JSON.stringify(got));
    assert.equal(calls, 0);
    assert.equal(readAssets(ts), assets);
    assert.deepEqual(layout(ts), before);
  });
}

// P13a admission             Answer or effect               Defer unchanged             Must never happen
// Follow-ups with mixed calls Admit report before readouts  Invalid applicable pause    Run either sampler on a bad report
// Valid observation          Use one assets publication     Unsupported quota history   Run an external sampler
// Valid snapshot and history  Sample, save the stamp, publish                           Publish before saving the stamp
const LIVE = BASE.replace("    status: ok", "    probe: {kind: codex}\n    status: ok").replace(
  "  - id: hidden\n",
  "  - id: hidden\n    probe: {kind: antigravity}\n",
);
const OBSERVED_BY_PROBE = "followups:\n  - {ref: work, needs: any}\n";

void test("a mixed probe admits the follow-up report before any readout", (t) => {
  const assets = LIVE + "followups:\n" + DATED;
  const ts = seed(t, assets, { "catalog.yaml": CATALOG, plans: "not a directory" });
  const before = layout(ts);
  const calls: string[] = [];
  const sample = (kind: string) => () => {
    calls.push(kind);
    return { ok: false, error: "unverified (fixture)" } as const;
  };
  const got = runProbeCommand(
    args(ts, ["--available", "local:fixture-model,hidden:fixture-model"]),
    {
      env: env(ts, "t3"),
      samplers: { codex: sample("codex"), antigravity: sample("antigravity") },
    },
  );
  assert.deepEqual(calls, []);
  assert.equal(got.status, "defer", JSON.stringify(got));
  assert.equal(readAssets(ts), assets);
  assert.deepEqual(layout(ts), before);
});

void test("an admitted observation cannot bypass the retained quota history preflight", (t) => {
  const assets = LIVE + OBSERVED_BY_PROBE;
  const ts = seed(t, assets, { "catalog.yaml": CATALOG, "history.order": "split" });
  const before = layout(ts);
  let calls = 0;
  const flags = ["--available", "hidden:fixture-model", "--ledger", join(ts, "history")];
  const got = runProbeCommand(args(ts, flags), {
    env: env(ts, "t3"),
    samplers: {
      antigravity: () => {
        calls++;
        return { ok: true, result: { used_percent: 20, window: "5h" } };
      },
    },
  });
  assert.equal(got.status, "defer", JSON.stringify(got));
  assert.equal(calls, 0);
  assert.equal(readAssets(ts), assets);
  assert.deepEqual(layout(ts), before);
});

void test("one admitted probe publishes its quota sample before observing follow-ups", (t) => {
  const assets = LIVE + OBSERVED_BY_PROBE;
  const ts = seed(t, assets, { "catalog.yaml": CATALOG });
  const effects: string[] = [];
  const flags = ["--available", "hidden:fixture-model", "--ledger", join(ts, "history")];
  const got = runProbeCommand(args(ts, flags), {
    env: env(ts, "t3"),
    samplers: {
      antigravity: () => {
        effects.push("sample");
        assert.equal(readAssets(ts), assets);
        return { ok: true, result: { used_percent: 20, window: "5h" } };
      },
    },
    hooks: { afterRename: () => effects.push("save") },
    onQuotaSamples: (_ledger, rows) => {
      effects.push(readAssets(ts).includes("seen_at:") ? "premature" : "publish");
      assert.deepEqual(
        rows.map((row) => row.provider),
        ["hidden"],
      );
    },
  });
  assert.equal(got.status, "handled");
  assert.equal(got.exitCode, 0, got.stdout + got.stderr);
  assert.ok(got.stdout.includes("1 follow-up(s) due above"));
  assert.deepEqual(effects, ["sample", "save", "publish", "save"]);
  assert.equal(readAssets(ts).split(`seen_at: ${NOW}`).length - 1, 1);
});

// Recovery and pause admission     Answered                  Defer unchanged
// Host inventory                   Report eligible entries   Unreadable active pause before any readout
// Explicit offers, local readout   Keep a closed pool native Unreadable newly eligible pause after only local I/O
// External sample                  Keep native retry         Never replay an external effect
const EXHAUSTED_CODEX =
  "version: 1\nproviders:\n  - id: codex\n    family: openai\n    status: exhausted\nfollowups:\n" +
  DATED;
const BROKEN_PAUSE = LEGACY_PLAN.replace('{"item owner-id": "waiting"}', "{");

function readExhaustedPool(
  t: TestContext,
  plan: string,
  harness: string | undefined,
  used: number,
) {
  const home = seed(t, EXHAUSTED_CODEX, { "catalog.yaml": CATALOG, "plans/project.md": plan });
  const before = layout(home);
  const flags = harness === undefined ? [] : ["--available", "codex:fixture-model"];
  let calls = 0;
  const result = runProbeCommand(args(home, flags), {
    env: env(home, harness),
    samplers: {
      codex: () => {
        calls++;
        return { ok: true, result: { used_percent: used, window: "5h" } };
      },
    },
  });
  return { result, calls, before, home };
}

for (const [plan, text] of [
  ["a corrupt pause", BROKEN_PAUSE],
  ["an irregular legacy table", LEGACY_PLAN + "| short | Second |\n"],
] as const) {
  for (const harness of [undefined, "t3"]) {
    void test("recovery with " + plan + " in " + (harness ?? "host"), (t) => {
      const { result, calls, before, home } = readExhaustedPool(t, text, harness, 5);
      assert.deepEqual(
        { decision: result.status, calls, assets: readAssets(home), layout: layout(home) },
        {
          decision: "defer",
          calls: harness === undefined ? 0 : 1,
          assets: EXHAUSTED_CODEX,
          layout: before,
        },
      );
    });
  }
}

void test("explicit offers skip a corrupt pause if local quota stays exhausted", (t) => {
  const { result, calls, home } = readExhaustedPool(t, BROKEN_PAUSE, "t3", 100);
  assert.equal(result.status, "handled");
  assert.equal(result.exitCode, 4, result.stdout + result.stderr);
  assert.equal(calls, 1);
  assert.ok(readAssets(home).includes("used_percent: 100"));
});

void test("host admission omits a hold for a follow-up that stays pending", (t) => {
  const assets = EXHAUSTED_CODEX.replace("id: codex", "id: manual");
  const got = compare(t, assets, [], undefined, { "plans/project.md": LEGACY_PLAN });
  assert.equal(got.stdout, "action: no provider was probed; run select to apply them\n");
  assert.equal(got.writes, 0);
});
