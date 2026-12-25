import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runTick } from "./entry.ts";
import { runCases, tick, type Case } from "./harness.process.test.ts";

// The recovery blocks of a batch tick: one block per claim, at most ten owners and blocks, and the
// claim state that keeps them quiet for the day. Each case runs the real orch.py beside the port.
const NOW = ["--now", "2026-03-04T05:06:07Z"];
const OLD = "2026-03-04T01:00:00Z";
const header = "| ID | Item | State | Needs owner | Threads | Thread harnesses |";
const rule = "| --- | --- | --- | --- | --- | --- |";
const row = (id: string, threads = "", harnesses = ""): string =>
  `| ${id} | ${id} title | in progress | no | ${threads} | ${harnesses} |`;
const plan = (owner: string | null, rows: string[]): string =>
  [
    "# plan",
    "",
    "## Current state",
    "",
    ...(owner === null ? [] : [`- Owner thread: ${owner}`, ""]),
    "### Items",
    header,
    rule,
    ...rows,
    "",
  ].join("\n");
type Thread = Record<string, unknown>;
const thread = (id: string, outcome: string, extra: Thread = {}): Thread => ({
  id,
  status: "idle",
  last_run_outcome: outcome,
  last_activity_at: OLD,
  ...extra,
});
const ids = (count: number): number[] => Array.from({ length: count }, (_, at) => at);

function run(
  name: string,
  plans: Record<string, string>,
  threads: Thread[],
  extra: Partial<Case> = {},
  listing?: Record<string, unknown>,
  state?: string,
): Case {
  const home = Object.fromEntries(
    Object.entries(plans).map(([slug, text]) => [`plans/${slug}.md`, text]),
  );
  if (state !== undefined) home["plans/.conversations.tick.json"] = state;
  return tick(name, ["--snapshot", "s.json", ...NOW], {
    files: { "s.json": JSON.stringify({ threads, ...(listing ? { listing } : {}) }) },
    home,
    mutates: true,
    ...extra,
  });
}

const one = (rows: string[], owner: string | null = "owner-1") => ({ p: plan(owner, rows) });
const outcomes = ["failed", "interrupted", "cancelled", "completed", "unknown", "quota"];
const claimed = (key: string, day: string): string =>
  JSON.stringify({ days: { [key]: day }, observed_at: "x", alerts: [] });
const KEY = '["owner-1", "t-1"]';
const open = { coverage: "open", harness: "t3" };

const cases: Case[] = [
  ...outcomes.map((outcome) =>
    run(`a ${outcome} alert`, one([row("a-1", "t-1")]), [thread("t-1", outcome)]),
  ),
  ...["cancelled", "failed", "completed"].map((outcome) =>
    run(`an ownerless ${outcome} alert`, one([row("a-1", "t-1")], null), [thread("t-1", outcome)]),
  ),
  run("a quota alert with a reset", one([row("a-1", "t-1")]), [
    thread("t-1", "quota", { reset_at: "2026-03-05T01:02:03.5+02:00" }),
  ]),
  run("a failed alert with a reset", one([row("a-1", "t-1")]), [
    thread("t-1", "failed", { reset_at: "2026-03-05T01:02:03Z" }),
  ]),
  ...["2026-W10-4T01:02:03Z", "2026-03-04T01:02:03"].flatMap((at) =>
    ["reset_at", "last_activity_at"].map((field) =>
      run(
        `${field} ${at} beside an item without a thread`,
        one([row("a-1", "t-1"), row("a-2")]),
        [thread("t-1", "quota", { [field]: at })],
        { defers: true },
      ),
    ),
  ),
  tick("a week date among repeated listing rows", ["--from", "t3", "l.json", ...NOW], {
    files: {
      "l.json": JSON.stringify({
        threads: [
          { threadId: "t-1", status: "failed", updatedAt: "2026-W10-3T01:02:03Z" },
          { threadId: "t-1", status: "completed", updatedAt: "2026-03-01T01:00:00Z" },
        ],
        nextCursor: null,
        total: 2,
      }),
    },
    home: { "plans/p.md": plan("owner-1", [row("a-1", "t-1")]) },
    defers: true,
  }),
  run("no thread", one([row("a-1")]), []),
  run("not open", one([row("a-1", "t-1", '{"t-1": "t3"}')]), [], {}, open),
  run("assigned harness in the state", one([row("a-1", "t-1", '{"t-1": "t3"}')]), [
    thread("t-1", "failed"),
  ]),
  run("two items of one thread", one([row("a-1", "t-1"), row("a-2", "t-1")]), [
    thread("t-1", "failed"),
  ]),
  run("more assignments than the cap", one(ids(12).map((at) => row(`a-${at}`, "t-1"))), [
    thread("t-1", "failed"),
  ]),
  run(
    "more blocks than the cap",
    one(ids(12).map((at) => row(`a-${at}`, `t-${at}`))),
    ids(12).map((at) => thread(`t-${at}`, "completed")),
  ),
  run(
    "more owners than the cap",
    Object.fromEntries(ids(12).map((at) => [`p${at}`, plan(`owner-${at}`, [row("a-1")])])),
    [],
  ),
  run(
    "claimed today",
    one([row("a-1", "t-1")]),
    [thread("t-1", "failed")],
    {},
    undefined,
    claimed(KEY, "2026-03-04"),
  ),
  run(
    "claimed yesterday",
    one([row("a-1", "t-1")]),
    [thread("t-1", "failed")],
    {},
    undefined,
    claimed(KEY, "2026-03-03"),
  ),
  run(
    "a claimed block among new ones",
    one([row("a-1", "t-1"), row("a-2", "t-2")]),
    [thread("t-1", "failed"), thread("t-2", "completed")],
    {},
    undefined,
    claimed(KEY, "2026-03-04"),
  ),
  run("shell characters", one([row("a-1", "it's-1")], "own'er$1"), [thread("it's-1", "completed")]),
  run(
    "a command longer than a line",
    { ["p".repeat(180)]: plan("owner-1", [row("a".repeat(150), "t-1")]) },
    [thread("t-1", "failed")],
  ),
  run("a stalled and an unobserved thread", one([row("a-1", "t-1"), row("a-2", "t-2")]), [
    thread("t-1", "unknown"),
  ]),
  run(
    "codex recovery",
    one([row("a-1", "t-1")]),
    [thread("t-1", "unknown")],
    { defers: true },
    {
      harness: "codex",
    },
  ),
  run("a text harness", one([row("a-1", "t-1")]), [thread("t-1", "failed", { harness: "t3" })]),
  ...["2026-03-05T01:02:03Z", "2026-03-05 01:02:03.25-03:30", "0001-01-01T00:00:00+23:59"].map(
    (reset_at) =>
      run(`a reset at ${reset_at}`, one([row("a-1", "t-1")]), [
        thread("t-1", "quota", { reset_at }),
      ]),
  ),
  ...["0000-03-05T01:02:03Z", "2026-03-05T01:02:03+00:00:00.5", "2026-03-05T24:00:00Z"].flatMap(
    (at) =>
      ["reset_at", "last_activity_at"].map((field) =>
        run(`${field} ${at}`, one([row("a-1", "t-1")]), [thread("t-1", "quota", { [field]: at })], {
          defers: true,
        }),
      ),
  ),
  run(
    "a harness with a lone surrogate",
    one([row("a-1", "t-1")]),
    [thread("t-1", "failed", { harness: "\ud800" })],
    { defers: true },
  ),
  run(
    "an activity time with a lone surrogate",
    one([row("a-1", "t-1")]),
    [thread("t-1", "failed", { last_activity_at: "2026-03-04\ud80001:00:00Z" })],
    { defers: true },
  ),
  run(
    "a claimed key with a lone surrogate",
    one([row("a-1", "t-1")]),
    [thread("t-1", "failed")],
    { defers: true },
    undefined,
    claimed("\ud800", "2026-03-04"),
  ),
  run("a null harness", one([row("a-1", "t-1")]), [thread("t-1", "failed", { harness: null })]),
  run("a false harness", one([row("a-1", "t-1")]), [thread("t-1", "failed", { harness: false })], {
    defers: true,
  }),
  run(
    "a zero harness under an assigned one",
    one([row("a-1", "t-1", '{"t-1": "t3"}')]),
    [thread("t-1", "failed", { harness: 0 })],
    { defers: true },
  ),
  ...[[], {}, 1.5, true, "caf\u00e9"].map((harness) =>
    run(
      `a harness ${JSON.stringify(harness)}`,
      one([row("a-1", "t-1")]),
      [thread("t-1", "completed", { harness })],
      { defers: true },
    ),
  ),
  ...["2026-W10-4T01:02:03Z", "0000-03-05T01:02:03Z", "2026-03-05T01:02:03+00:00:00.5"].flatMap(
    (at) => [
      run(
        `${at} on a repeated row`,
        one([row("a-1", "t-1")]),
        [thread("t-1", "failed"), thread("t-1", "completed", { last_activity_at: at })],
        { defers: true },
      ),
      run(
        `${at} on a row with an invalid id`,
        one([row("a-1", "t-1")]),
        [thread("t-1", "failed"), thread("bad id", "failed", { reset_at: at })],
        { defers: true },
      ),
      tick(`${at} on a listing row with an invalid id`, ["--from", "t3", "l.json", ...NOW], {
        files: {
          "l.json": JSON.stringify({
            threads: [
              { threadId: "t-1", status: "failed", updatedAt: OLD },
              { threadId: "bad id", status: "failed", updatedAt: at },
            ],
            nextCursor: null,
            total: 2,
          }),
        },
        home: { "plans/p.md": plan("owner-1", [row("a-1", "t-1")]) },
        defers: true,
      }),
    ],
  ),
  run(
    "a non-ASCII plan slug with an alert",
    { ["caf\u00e9"]: plan("owner-1", [row("a-1", "t-1")]) },
    [thread("t-1", "failed")],
    { defers: true },
  ),
];

await runCases(cases);

const scripts = new URL("../../../../skills/agent-orchestration/scripts/", import.meta.url)
  .pathname;
/** Python takes the claim lock (argv[1]), claims (argv[3] into argv[2]) while the tick waits. */
const CLAIMER = [
  "import sys,time",
  `sys.path.insert(0, ${JSON.stringify(scripts)})`,
  "import orch_ledger",
  "with orch_ledger._sqlite_lock(sys.argv[1]):",
  "    print('held', flush=True)",
  "    time.sleep(0.7)",
  "    open(sys.argv[2], 'w').write(sys.argv[3])",
  "    time.sleep(0.5)",
].join("\n");

await test("a claim another tick makes while this one waits for the lock is not repeated", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tick-race-"));
  const plans = join(dir, "home/plans");
  const state = join(plans, ".conversations.tick.json");
  mkdirSync(plans, { recursive: true });
  mkdirSync(join(dir, "work"));
  writeFileSync(join(plans, "p.md"), plan("owner-1", [row("a-1")]));
  writeFileSync(join(dir, "work/s.json"), JSON.stringify({ threads: [] }));
  const env = {
    cwd: join(dir, "work"),
    assetsPath: join(dir, "home/assets.yaml"),
    home: join(dir, "home"),
    env: { PATH: process.env.PATH, TZ: process.env.TZ, HOME: join(dir, "user") },
  };
  const key = '["owner-1", "p", "a-1"]';
  const args = [state + ".lock.sqlite", state, claimed(key, "2026-03-04")];
  const holder = spawn("python3", ["-B", "-c", CLAIMER, ...args], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    await new Promise((done) => holder.stdout.once("data", done));
    const result = runTick(["--snapshot", "s.json", ...NOW], env);
    if (result.status !== "handled") return assert.fail(`deferred: ${result.reason}`);
    assert.equal(result.stdout, "conversations: 1 no-thread\naction: none\n");
    assert.ok(readFileSync(state, "utf8").startsWith(`{"days": {${JSON.stringify(key)}: `));
  } finally {
    holder.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

await test("a reset while waiting for the lock records quality rows instead of dropping them", async () => {
  const { existsSync } = await import("node:fs");
  const { tryLockDb } = await import("../shared/lock-db.ts");
  const dir = mkdtempSync(join(tmpdir(), "tick-quality-race-"));
  const home = join(dir, "home");
  const plans = join(home, "plans");
  const state = join(plans, ".conversations.tick.json");
  const lock = state + ".lock.sqlite";
  mkdirSync(plans, { recursive: true });
  mkdirSync(join(dir, "work"));
  writeFileSync(join(home, "assets.yaml"), "preferences:\n  ledger:\n    usage_enabled: true\n");
  writeFileSync(join(plans, "p.md"), plan("owner-1", [row("a-1", "t-1")]));
  writeFileSync(
    join(dir, "work/s.json"),
    JSON.stringify({
      threads: [
        {
          id: "t-1",
          status: "idle",
          last_run_outcome: "unknown",
          last_activity_at: "2026-03-04T01:00:00Z",
        },
      ],
    }),
  );
  const key = '["owner-1", "t-1"]';
  writeFileSync(state, claimed(key, "2026-03-04"));
  const env = {
    cwd: join(dir, "work"),
    assetsPath: join(home, "assets.yaml"),
    home,
    env: { PATH: process.env.PATH, TZ: process.env.TZ, HOME: join(dir, "user") },
  };
  const holder = spawn("python3", ["-B", "-c", CLAIMER, lock, state, '{"days": {}}\n'], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    await new Promise((done) => holder.stdout.once("data", done));
    const tickArgs = ["--snapshot", "s.json", ...NOW];
    const result = runTick(tickArgs, env);
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, 0);
    assert.equal(existsSync(join(home, "ledger.jsonl")), true);
    const lines = readFileSync(join(home, "ledger.jsonl"), "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    assert.equal((JSON.parse(lines[0] ?? "{}") as { event?: string }).event, "stalled-tick");
    const reacquired = tryLockDb(lock);
    assert.ok(reacquired !== undefined);
    reacquired.release();
  } finally {
    holder.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Approved #498 difference: Python reports the owner's own finished thread as
// `finished-unreported`; the engine (`tick` and `supervise`) reports `self-assigned` with #498's
// reconcile action.
const applySelfAssignedDiff = (stdout: string, withOtherBlock: boolean): string =>
  stdout
    .replace("1 finished-unreported", "1 self-assigned")
    .replace(
      "  finished-unreported for p/a-1: collect the worker's result and fill <state> with the resulting plan state",
      "  self-assigned for p/a-1: reconcile the item with its next milestone; no child result to collect",
    )
    .replace(
      "action: route the listed blocks\n",
      withOtherBlock
        ? "action: route the listed blocks; reconcile p/a-1 with its next milestone; no child result to collect\n"
        : "action: reconcile p/a-1 with its next milestone; no child result to collect\n",
    );

function makeSelfAssignedBox(rows: string[], threads: Thread[], ledger?: string) {
  const dir = mkdtempSync(join(tmpdir(), "tick-self-assigned-"));
  const home = join(dir, "home");
  const ao = join(home, ".config/agent-orchestration");
  const plans = join(ao, "plans");
  const stateDir = join(home, ".local/state/agent-orchestration");
  const work = join(dir, "work");
  mkdirSync(plans, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(join(ao, "assets.yaml"), "preferences:\n  ledger:\n    usage_enabled: true\n");
  writeFileSync(join(stateDir, "host-id"), "00000000000000000000000000000001\n");
  writeFileSync(join(plans, "p.md"), plan("owner-1", rows));
  writeFileSync(join(work, "s.json"), JSON.stringify({ threads }));
  if (ledger !== undefined) writeFileSync(join(ao, "ledger.jsonl"), ledger);
  return {
    dir,
    home,
    work,
    assets: join(ao, "assets.yaml"),
    ledger: join(ao, "ledger.jsonl"),
    state: join(plans, ".conversations.tick.json"),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8", TZ: "UTC" },
  };
}

const readLedgerSansId = (path: string) =>
  readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      delete parsed.idempotency_key;
      return parsed;
    });

const applySelfAssignedStateDiff = (state: string): string =>
  state.replace('"classification": "finished-unreported"', '"classification": "self-assigned"');

await test("#498 approved difference: the owner's own finished thread emits self-assigned like supervise", () => {
  const root = new URL("../../../..", import.meta.url).pathname;
  const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
  const box = makeSelfAssignedBox([row("a-1", "owner-1")], [thread("owner-1", "completed")]);
  try {
    const argv = ["--snapshot", "s.json", ...NOW];
    const pyRes = spawnSync("python3", [orch, "tick", ...argv], {
      cwd: box.work,
      env: { ...box.env, _AO_HANDED_OFF: "1" },
      encoding: "utf8",
    });
    const pyState = readFileSync(box.state, "utf8");
    rmSync(box.state);
    const natRes = runTick(argv, {
      cwd: box.work,
      assetsPath: box.assets,
      home: box.home,
      env: box.env,
    });
    assert.equal(natRes.status, "handled", JSON.stringify(natRes));
    assert.equal(natRes.exitCode, pyRes.status);
    assert.equal(natRes.stderr, pyRes.stderr);
    assert.equal(natRes.stdout, applySelfAssignedDiff(pyRes.stdout, false));
    assert.equal(
      natRes.stdout.includes(
        "self-assigned for p/a-1: reconcile the item with its next milestone; no child result to collect",
      ),
      true,
    );
    assert.equal(natRes.stdout.includes(" --state '<state>'"), true);
    assert.equal(readFileSync(box.state, "utf8"), applySelfAssignedStateDiff(pyState));
    // Verify Python continues cleanly after native writes `self-assigned` into state (rollback).
    const pyNext = spawnSync("python3", [orch, "tick", ...argv], {
      cwd: box.work,
      env: { ...box.env, _AO_HANDED_OFF: "1" },
      encoding: "utf8",
    });
    assert.equal(pyNext.status, 0);
    assert.equal(pyNext.stderr, "");
    assert.equal(pyNext.stdout, "conversations: 1 finished-unreported\naction: none\n");
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("#498 approved difference: owner's own finished thread beside a stalled alert preserves claims and stalled ledger row", () => {
  const root = new URL("../../../..", import.meta.url).pathname;
  const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
  const box = makeSelfAssignedBox(
    [row("a-1", "owner-1"), row("a-2", "t-2")],
    [thread("owner-1", "completed"), thread("t-2", "unknown")],
  );
  try {
    const argv = ["--snapshot", "s.json", ...NOW];
    // Reuse the same state path so the SHA-256 `claim` hash in ledger.jsonl matches byte-for-byte.
    const pyRes = spawnSync("python3", [orch, "tick", ...argv], {
      cwd: box.work,
      env: { ...box.env, _AO_HANDED_OFF: "1" },
      encoding: "utf8",
    });
    const pyState = readFileSync(box.state, "utf8");
    const pyRows = readLedgerSansId(box.ledger);
    rmSync(box.state);
    rmSync(box.ledger);
    const natRes = runTick(argv, {
      cwd: box.work,
      assetsPath: box.assets,
      home: box.home,
      env: box.env,
    });
    assert.equal(natRes.status, "handled", JSON.stringify(natRes));
    assert.equal(natRes.exitCode, pyRes.status);
    assert.equal(natRes.stderr, pyRes.stderr);
    assert.equal(natRes.stdout, applySelfAssignedDiff(pyRes.stdout, true));
    assert.equal(readFileSync(box.state, "utf8"), applySelfAssignedStateDiff(pyState));
    const natRows = readLedgerSansId(box.ledger);
    assert.deepEqual(natRows, pyRows);
    assert.equal(natRows.length, 1);
    assert.equal(natRows[0]?.event, "stalled-tick");
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});

await test("#498: self-assigned owner thread is excluded from active tier-action checks", () => {
  const fastRow =
    JSON.stringify({
      event: "usage",
      tier_thread: "owner-1",
      service_tier: "fast",
      provider: "codex",
      ts: "2026-03-04T01:00:00+00:00",
    }) + "\n";
  const box = makeSelfAssignedBox(
    [row("a-1", "owner-1")],
    [thread("owner-1", "completed")],
    fastRow,
  );
  try {
    const natRes = runTick(["--snapshot", "s.json", ...NOW], {
      cwd: box.work,
      assetsPath: box.assets,
      home: box.home,
      env: box.env,
    });
    assert.equal(natRes.status, "handled", JSON.stringify(natRes));
    assert.equal(natRes.exitCode, 0);
    assert.equal(natRes.stdout.includes("1 self-assigned"), true);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
});
