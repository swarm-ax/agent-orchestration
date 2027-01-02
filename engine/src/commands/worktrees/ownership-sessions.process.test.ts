import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

import pinned from "../../../contracts/swarmready-tools.json" with { type: "json" };
import { fixture, type Snapshot } from "./ownership-fixture.test.ts";
import { sessionsCommandEnv } from "./ownership-source.ts";

type Fixture = ReturnType<typeof fixture>;
const active = { id: "thread", state: "completed" };
const closed = { ...active, settled: true };
const fileArgs = (fx: Fixture) => ["--sessions-file", fx.sessions];
const orch = resolve(import.meta.dirname, "../../../../bin/orch");

function probe(fx: Fixture, args = fileArgs(fx), command?: string) {
  const child = spawnSync(
    orch,
    ["worktrees", "ownership", "--repo-dir", fx.repo, "--json", ...args],
    {
      env: { ...fx.env, [sessionsCommandEnv]: command },
      encoding: "utf8",
    },
  );
  assert.equal(child.status, 0, child.stderr);
  return { snapshot: JSON.parse(child.stdout) as Snapshot, stderr: child.stderr };
}

function failed(snapshot: Snapshot) {
  assert.equal(snapshot.complete, false);
  assert.deepEqual(snapshot.sources.at(-1), { id: "sessions", status: "failed" });
}

void test("sessions preserve ownership for live, pending and resumable sessions", (t) => {
  const fx = fixture(t);
  const variants = [
    { ...closed, run: "running" },
    { ...closed, pendingBackgroundTasks: [{ taskId: "job" }] },
    { ...closed, state: "paused" },
    active,
    { ...closed, resumable: true },
    { ...closed, retry: true },
  ];
  fx.exportSessions(variants.map((row, id) => ({ ...row, id: String(id), branch: "topic" })));
  const { snapshot } = probe(fx);
  assert.equal(snapshot.complete, true);
  assert.deepEqual(
    snapshot.claims,
    variants.map((_, id) => ({
      owner_ref: String(id),
      state: "active",
      branch: "refs/heads/topic",
    })),
  );
});

void test("sessions recognize a coordinator without a checkout and retain a missing checkout's branch", (t) => {
  const fx = fixture(t);
  const path = join(fx.root, "gone");
  fx.exportSessions([
    { ...active, id: "coordinator", state: "running", checkout: "none" },
    { ...active, id: "stopped", path, branch: "topic" },
    { ...active, id: "unlocated", path },
    { ...active, id: "running", run: "running", path, branch: "another" },
  ]);
  const { snapshot, stderr } = probe(fx);
  assert.equal(snapshot.complete, true, stderr);
  assert.deepEqual(snapshot.claims, [
    { owner_ref: "stopped", state: "active", branch: "refs/heads/topic" },
    { owner_ref: "running", state: "active", branch: "refs/heads/another" },
  ]);
  assert.ok(stderr.includes("note: sessions: checkout for unlocated is missing"), stderr);
});

void test("sessions fail closed when a running session's locator vanishes or its child is unresolved", (t) => {
  const fx = fixture(t);
  for (const row of [
    { ...closed, run: "running", path: join(fx.root, "gone") },
    { ...active, state: "running", kind: "subagent", child_thread_id: null, branch: "topic" },
  ]) {
    fx.exportSessions([row]);
    failed(probe(fx).snapshot);
  }
});

void test("a successful SwarmReady envelope accepts both terminal states and rejects contradictory checkout claims", (t) => {
  const fx = fixture(t);
  const data = { repo: fx.repo, complete: true, observed_at: new Date().toISOString() };
  const envelope = {
    schema: 1,
    ok: true,
    command: "swarmready worktree sessions",
    warnings: [],
    error: null,
  };
  const terminal = ["completed", "closed"].map((state) => ({
    ...closed,
    id: state,
    state,
    path: fx.repo,
  }));
  const inspect = (sessions: object[], extra?: object) => {
    writeFileSync(
      fx.sessions,
      JSON.stringify({ ...envelope, data: { ...data, sessions }, ...extra }),
    );
    return probe(fx).snapshot;
  };
  assert.deepEqual(
    inspect(terminal).claims,
    terminal.map(({ id, path }) => ({ owner_ref: id, state: "clear", path })),
  );
  failed(inspect(terminal, { ok: false }));
  failed(inspect(terminal, { schema: 2 }));
  for (const locator of [
    { path: fx.repo },
    { admin_dir: fx.repo },
    { branch: "topic" },
    { pr: {} },
  ])
    failed(inspect([{ ...active, checkout: "none", ...locator }]));
});

void test("sessions fail closed for path errors other than ENOENT, even with a valid branch", (t) => {
  const fx = fixture(t);
  const loop = join(fx.root, "loop");
  symlinkSync(loop, loop);
  const denied = join(fx.root, "denied");
  mkdirSync(join(denied, "child"), { recursive: true });
  chmodSync(denied, 0o600);
  try {
    for (const [path, code] of [
      [loop, "ELOOP"],
      [join(denied, "child"), "EACCES"],
    ] as const) {
      if (code === "EACCES" && process.getuid?.() === 0) continue;
      fx.exportSessions([{ ...active, path, branch: "topic" }]);
      const { snapshot, stderr } = probe(fx);
      failed(snapshot);
      assert.ok(stderr.includes(code), stderr);
    }
  } finally {
    chmodSync(denied, 0o700);
  }
});

void test("sessions fail closed for future, foreign or corrupt exports", (t) => {
  const fx = fixture(t);
  for (const overrides of [
    { observed_at: new Date(Date.now() + 60_000).toISOString() },
    { repo: "example.test/other/repo" },
  ]) {
    fx.exportSessions([], overrides);
    failed(probe(fx).snapshot);
  }
  for (const content of ["{", Buffer.from([0xff])]) {
    writeFileSync(fx.sessions, content);
    failed(probe(fx).snapshot);
  }
});

void test("the sessions command receives the repo as argv and its timeout or failure keeps ownership unknown", (t) => {
  const fx = fixture(t);
  const stub = join(fx.root, "stub exporter.cjs");
  const userdata = join(fx.root, "custom userdata");
  fx.env.T3_USERDATA_DIR = userdata;
  writeFileSync(
    stub,
    `
    const [mode, userdata, flag, repo, json] = process.argv.slice(2);
    if (flag !== "--repo-dir" || json !== "--json" || process.cwd() !== repo) process.exit(9);
    if (process.env.T3_USERDATA_DIR !== userdata) process.exit(10);
    if (mode === "timeout") setInterval(() => {}, 100);
    const data = {
      repo, complete: true, observed_at: new Date().toISOString(),
      sessions: [{ id: "stub", state: "running", checkout: "none" }],
    };
    console.log(mode === "invalid" ? "{" : JSON.stringify({ schema: 1, ok: true, data }));
    if (mode === "fail") process.exit(1);
  `,
  );
  const command = (mode: string) => JSON.stringify([process.execPath, stub, mode, userdata]);
  assert.equal(probe(fx, [], command("ok")).snapshot.complete, true);
  for (const mode of ["fail", "invalid", "timeout"]) {
    if (mode === "timeout") fx.env.AO_WORKTREES_SESSIONS_TIMEOUT_MS = "1000";
    const { snapshot, stderr } = probe(fx, [], command(mode));
    failed(snapshot);
    if (mode === "timeout")
      assert.ok(stderr.includes("after 1000 ms; raise AO_WORKTREES_SESSIONS_TIMEOUT_MS"), stderr);
  }
  fx.env.AO_WORKTREES_SESSIONS_TIMEOUT_MS = "soon";
  const invalid = probe(fx, [], command("ok"));
  failed(invalid.snapshot);
  assert.ok(invalid.stderr.includes("set AO_WORKTREES_SESSIONS_TIMEOUT_MS"), invalid.stderr);
  failed(probe(fx, [], "not argv").snapshot);
  fx.exportSessions([]);
  assert.equal(probe(fx, fileArgs(fx), command("fail")).snapshot.complete, true);
});

for (const [label, kind, moves, complete, calls] of [
  ["unrelated thread churn does not reread", "unrelated", 1, true, 2],
  ["unrelated metadata churn does not reread", "unrelated-meta", 1, true, 2],
  ["relevant thread state change rereads once", "relevant-state", 1, true, 4],
  ["relevant thread checkout change rereads once", "relevant-checkout", 1, true, 4],
  ["relevant thread keeps changing stays incomplete", "relevant-state", 3, false, 4],
  ["relevant thread disappears stays incomplete", "relevant-gone", 3, false, 4],
  ["linked child thread changes rereads once", "child-state", 1, true, 4],
  ["linked child thread disappears stays incomplete", "child-gone", 3, false, 4],
  ["linked parent thread changes rereads once", "parent-state", 1, true, 4],
] as const) {
  void test(`sessions that move during the thread lookup: ${label}`, (t) => {
    const fx = fixture(t);
    const stub = join(fx.root, "moving.cjs"),
      log = join(fx.root, "calls");
    writeFileSync(
      stub,
      `
      const fs = require("node:fs");
      const [log, kind, moves, , repo] = process.argv.slice(2);
      const call = fs.existsSync(log) ? fs.readFileSync(log, "utf8").length + 1 : 1;
      fs.appendFileSync(log, "x");
      const changed = call > 1 && Math.min(call - 1, Number(moves)) > 0;
      const expanded = process.argv.includes("--thread-id");
      const secondPair = call >= 3;
      const moved = kind === "relevant-state" && Number(moves) >= 3 ? call >= 2 : changed && !secondPair;
      const makeSessions = () => {
        if (kind === "unrelated") {
          return [
            { id: "t1", state: "running", branch: moved ? "b1" : "b0" },
            { id: "t2", state: "running", checkout: "none" },
            { id: "t3", state: "running", checkout: "none" },
          ];
        }
        if (kind === "unrelated-meta") {
          return [
            { id: "t1", state: "running", branch: "b0", updated_at: moved ? "t2" : "t1" },
            { id: "t2", state: "running", checkout: "none", updated_at: moved ? "t2" : "t1" },
            { id: "t3", state: "running", checkout: "none" },
          ];
        }
        if (kind === "relevant-state") {
          const state = moved && call !== 3 ? (call % 2 === 0 ? "completed" : "running") : "running";
          const settled = state === "completed" ? true : undefined;
          return [
            { id: "t2", state, settled, checkout: "none" },
            { id: "t3", state: "running", checkout: "none" },
          ];
        }
        if (kind === "relevant-checkout") {
          return [
            { id: "t2", state: "running", branch: moved ? "b1" : "b0" },
            { id: "t3", state: "running", checkout: "none" },
          ];
        }
        if (kind === "relevant-gone") {
          const rows = [{ id: "t3", state: "running", checkout: "none" }];
          if (!expanded) rows.unshift({ id: "t2", state: "running", checkout: "none" });
          return rows;
        }
        if (kind === "child-state") {
          return [
            { id: "t2", state: "running", kind: "subagent", child_thread_id: "c1", checkout: "none" },
            { id: "c1", state: moved ? "completed" : "running", settled: moved ? true : undefined, checkout: "none" },
            { id: "t3", state: "running", checkout: "none" },
          ];
        }
        if (kind === "child-gone") {
          const rows = [
            { id: "t2", state: "completed", kind: "subagent", child_thread_id: "c1", checkout: "none" },
            { id: "t3", state: "running", checkout: "none" },
          ];
          if (!expanded) rows.push({ id: "c1", state: "running", checkout: "none" });
          return rows;
        }
        if (kind === "parent-state") {
          return [
            { id: "p1", state: "running", kind: "subagent", child_thread_id: "t2", branch: moved ? "p1-b1" : "p1-b0" },
            { id: "t2", state: "running", checkout: "none" },
            { id: "t3", state: "running", checkout: "none" },
          ];
        }
        return [];
      };
      const all = makeSessions();
      const rows = expanded ? all : all.filter((row) => row.id !== "t3");
      console.log(JSON.stringify({
        repo, complete: true, observed_at: new Date().toISOString(), sessions: rows,
      }));
    `,
    );
    const planThreads = "t2, t3";
    writeFileSync(
      join(fx.plans, "p.md"),
      `## Current state\n| ID | State | Threads |\n| --- | --- | --- |\n| a | in progress | ${planThreads} |\n`,
    );
    const { snapshot, stderr } = probe(
      fx,
      [],
      JSON.stringify([process.execPath, stub, log, kind, String(moves)]),
    );
    assert.equal(snapshot.complete, complete, stderr);
    assert.equal(readFileSync(log, "utf8").length, calls, stderr);
    if (!complete) assert.ok(stderr.includes("sessions changed during thread lookup"), stderr);
  });
}

for (const [label, locatorKind, expectsReread] of [
  ["shared checkout path disappearing", "path", true],
  ["shared branch disappearing", "branch", true],
  ["shared admin_dir disappearing", "admin_dir", true],
  ["shared pr disappearing", "pr", true],
  ["different checkout path and branch churning", "different", false],
] as const) {
  void test(`sessions sharing a locator with a relevant thread: ${label}`, (t) => {
    const fx = fixture(t);
    const wt = join(fx.root, "wt");
    const otherWt = join(fx.root, "other-wt");
    fx.git("worktree", "add", "-b", "topic", wt);
    fx.git("worktree", "add", "-b", "other", otherWt);
    const admin = fx.git("-C", wt, "rev-parse", "--absolute-git-dir");
    const head = fx.git("rev-parse", "HEAD");
    const pr = { forge: "example.test", repo: fx.repo, id: 7, head_sha: head };
    const stub = join(fx.root, "shared-loc.cjs");
    const log = join(fx.root, "calls");
    writeFileSync(
      stub,
      `
      const fs = require("node:fs");
      const [log, locatorKind, wt, otherWt, admin, prJson, , repo] = process.argv.slice(2);
      const call = fs.existsSync(log) ? fs.readFileSync(log, "utf8").length + 1 : 1;
      fs.appendFileSync(log, "x");
      const expanded = process.argv.includes("--thread-id");
      const pr = JSON.parse(prJson);
      const locator =
        locatorKind === "path" ? { path: wt }
        : locatorKind === "branch" ? { branch: "topic" }
        : locatorKind === "admin_dir" ? { admin_dir: admin }
        : locatorKind === "pr" ? { pr }
        : { path: wt, branch: "topic" };
      const rows = [{ id: "t2", state: "completed", settled: true, ...locator }];
      if (locatorKind === "different") {
        rows.push({
          id: "other",
          state: "running",
          path: otherWt,
          branch: call === 1 ? "other" : "other-2",
        });
      } else if (!expanded) {
        rows.push({ id: "local", state: "running", ...locator });
      }
      if (expanded) rows.push({ id: "t3", state: "running", checkout: "none" });
      console.log(JSON.stringify({
        repo, complete: true, observed_at: new Date().toISOString(), sessions: rows,
      }));
    `,
    );
    writeFileSync(
      join(fx.plans, "p.md"),
      "## Current state\n| ID | State | Threads |\n| --- | --- | --- |\n| a | in progress | t2, t3 |\n",
    );
    const { snapshot, stderr } = probe(
      fx,
      [],
      JSON.stringify([
        process.execPath,
        stub,
        log,
        locatorKind,
        wt,
        otherWt,
        admin,
        JSON.stringify(pr),
      ]),
    );
    assert.equal(snapshot.complete, !expectsReread, stderr);
    assert.equal(readFileSync(log, "utf8").length, expectsReread ? 4 : 2, stderr);
    if (expectsReread) {
      assert.deepEqual(snapshot.sources[0], { id: "plans", status: "failed" });
      assert.deepEqual(snapshot.sources.at(-1), { id: "sessions", status: "failed" });
      assert.ok(stderr.includes("sessions changed during thread lookup"), stderr);
    }
  });
}

for (const [label, found, complete] of [
  ["is asked for again", true, true],
  ["that is gone stays incomplete", false, false],
] as const) {
  void test(`a thread the first export listed ${label}`, (t) => {
    const fx = fixture(t);
    const stub = join(fx.root, "leaving.cjs");
    writeFileSync(
      stub,
      `
      const [found, , repo, ...args] = process.argv.slice(2);
      const asked = args.filter((_, i) => args[i - 1] === "--thread-id");
      const x = { id: "x", state: "running", checkout: "none" };
      const sessions = asked.length === 0 ? [x]
        : [{ id: "y", state: "closed", checkout: "none" }, ...(found === "true" && asked.includes("x") ? [x] : [])];
      console.log(JSON.stringify({ repo, complete: true, observed_at: new Date().toISOString(), sessions }));
    `,
    );
    writeFileSync(
      join(fx.plans, "p.md"),
      "## Current state\n| ID | State | Threads |\n| --- | --- | --- |\n| a | in progress | x |\n| b | in progress | y |\n",
    );
    const { snapshot, stderr } = probe(
      fx,
      [],
      JSON.stringify([process.execPath, stub, String(found)]),
    );
    assert.equal(snapshot.complete, complete, stderr);
    // Once found again, the running thread must keep unclaimed checkouts protected.
    if (complete) assert.equal(snapshot.unclaimed, "unknown");
  });
}

void test("the pinned SwarmReady ownership check keeps a checkout on active claims, conflict or source failure", async (t) => {
  const fx = fixture(t);
  const path = join(fx.root, "linked");
  fx.git("worktree", "add", "-b", "topic", path);
  fx.exportSessions([{ ...closed, path }]);
  const module = "../../../node_modules/@swarm-ax/swarmready-tools/dist/worktree/ownership.js";
  const { ownershipPass } = (await import(module)) as {
    ownershipPass: (
      options: { repo: string; ownership: string },
      length: number,
    ) => Promise<{ check(candidate: { entry: { branch: string }; target: string }): string }>;
  };
  const file = join(fx.root, "snapshot.json");
  const ownership = join(fx.root, "ownership.json");
  writeFileSync(
    ownership,
    JSON.stringify({
      repo: fx.repo,
      file,
      maxAgeMs: 900_000,
      requiredSources: ["plans", "ledger", "sessions"],
    }),
    { mode: 0o600 },
  );
  const live =
    JSON.stringify({
      event: "dispatch-check",
      result: "ok",
      repo: "repo",
      run_id: "live",
      path,
    }) + "\n";
  for (const [ledger, expected] of [
    ["", "clear"],
    [live, "unknown"],
    ["{", "unknown"],
  ]) {
    writeFileSync(fx.ledger, ledger ?? "");
    writeFileSync(file, fx.orch(...fileArgs(fx)), { mode: 0o600 });
    const pass = await ownershipPass({ repo: fx.repo, ownership }, 40);
    assert.equal(pass.check({ entry: { branch: "topic" }, target: path }), expected);
  }
  writeFileSync(fx.ledger, "");
  const subagent = { id: "delegate", state: "running", kind: "subagent", path };
  const child = { id: "child", state: "running", checkout: "none" };
  for (const [child_thread_id, expected] of [
    [child.id, "active"],
    ["unlisted", "unknown"],
    [subagent.id, "unknown"],
  ]) {
    fx.exportSessions([{ ...subagent, child_thread_id }, child]);
    const { snapshot, stderr } = probe(fx);
    if (expected === "active") {
      assert.equal(snapshot.complete, true, stderr);
      assert.deepEqual(snapshot.claims, [{ owner_ref: subagent.id, state: "active", path }]);
    } else {
      failed(snapshot);
      assert.ok(stderr.includes("unresolved running subagent"), stderr);
    }
    writeFileSync(file, JSON.stringify(snapshot), { mode: 0o600 });
    const pass = await ownershipPass({ repo: fx.repo, ownership }, 40);
    assert.equal(pass.check({ entry: { branch: "topic" }, target: path }), expected);
  }
});
void test("closed sessions only clear physical locators, even when a shell checkout reuses the branch", (t) => {
  const fx = fixture(t);
  const path = join(fx.root, "linked");
  fx.git("worktree", "add", "-b", "topic", path);
  const admin_dir = fx.git("-C", path, "rev-parse", "--absolute-git-dir");
  const branch = "topic";
  const pr = { forge: "example.test", repo: fx.repo, id: 1, head_sha: fx.git("rev-parse", "HEAD") };
  fx.exportSessions([
    { ...closed, path, admin_dir, branch, pr },
    { ...closed, id: "branch-only", branch },
    { ...closed, id: "pr-only", pr },
  ]);
  fx.git("-C", path, "switch", "--detach");
  fx.git("worktree", "add", join(fx.root, "shell"), branch);
  const { snapshot } = probe(fx);
  assert.equal(snapshot.complete, true);
  assert.deepEqual(snapshot.claims, [
    { owner_ref: closed.id, state: "clear", path },
    { owner_ref: closed.id, state: "clear", admin_dir },
  ]);
  fx.exportSessions([{ ...active, state: "running", path, admin_dir, branch, pr }]);
  const live = probe(fx);
  assert.equal(live.snapshot.complete, true);
  assert.deepEqual(live.snapshot.claims, [
    { owner_ref: active.id, state: "active", path },
    { owner_ref: active.id, state: "active", admin_dir },
    { owner_ref: active.id, state: "active", branch: "refs/heads/topic" },
    { owner_ref: active.id, state: "active", pr },
  ]);
});

void test("ownership requires both fallback states and a closed v1 contract", (t) => {
  const fx = fixture(t);
  fx.exportSessions([{ ...active, checkout: "none" }]);
  const bin = join(fx.root, "bin", "swarmready");
  mkdirSync(join(fx.root, "bin"));
  writeFileSync(
    join(fx.root, "package.json"),
    JSON.stringify({
      name: "@swarm-ax/swarmready-tools",
      version: pinned.version,
      bin: { swarmready: "bin/swarmready" },
    }),
  );
  fx.env.AO_SWARMREADY_BIN = bin;
  const supported = {
    schema: 1,
    closedRoot: true,
    checkoutPin: true,
    unclaimed: ["unknown", "clear"],
  };
  for (const ownership of [
    undefined,
    { ...supported, schema: 2 },
    { ...supported, closedRoot: false },
    { ...supported, checkoutPin: false },
    { ...supported, unclaimed: ["clear"] },
    { ...supported, unclaimed: ["unknown"] },
    supported,
  ]) {
    const result = { schema: 1, ok: true, data: { ownership } };
    writeFileSync(bin, "#!/bin/sh\necho '" + JSON.stringify(result) + "'\n", { mode: 0o700 });
    const { snapshot } = probe(fx);
    assert.equal(snapshot.complete, ownership === supported);
    assert.equal(snapshot.unclaimed, "unknown");
  }
});

void test("plan lookup batches missing thread IDs and rejects inconsistent second exports", (t) => {
  const fx = fixture(t);
  const stub = join(fx.root, "lookup.cjs");
  const plan = join(fx.plans, "p.md");
  const table = "## Current state\n| ID | State | Threads |\n| --- | --- | --- |\n";
  writeFileSync(plan, table + "| a | in progress | z, local, a |\n| b | in progress | z |\n");
  writeFileSync(
    stub,
    `
 const [mode,flag,repo,...args]=process.argv.slice(2);
 const more=args.length>1;
 if(flag!=="--repo-dir"||JSON.stringify(args)!==JSON.stringify(more?["--thread-id","a","--thread-id","local","--thread-id","z","--json"]:["--json"]))process.exit(2);
 const row={id:"local",state:"open",checkout:"none"};
 const data={repo,complete:true,observed_at:new Date().toISOString(),sessions:[row]};
 if(more){
  if(mode==="old") process.exit(2);
  data.sessions.push({...row,id:"a"},{...row,id:"z"});
  if(mode==="duplicate")data.sessions.push({...row,id:"z"});
  if(mode==="omit")data.sessions.pop();
  if(mode==="partial")data.complete=false;
  if(mode==="conflict")row.state="closed";
  if(mode==="locator")data.sessions[1].branch="unexpected";
  if(mode==="stale")data.observed_at="2020-01-01T00:00:00.000Z";
  if(mode==="invalid")data.observed_at="invalid";
 }
 console.log(JSON.stringify(data));
 `,
  );
  const run = (mode: string) =>
    probe(fx, [], JSON.stringify([process.execPath, stub, mode])).snapshot;
  assert.equal(run("ok").complete, true);
  for (const mode of [
    "old",
    "duplicate",
    "omit",
    "partial",
    "conflict",
    "locator",
    "stale",
    "invalid",
  ]) {
    const snapshot = run(mode);
    assert.equal(snapshot.complete, false, mode);
    assert.deepEqual(snapshot.sources[0], { id: "plans", status: "failed" });
  }
  writeFileSync(plan, table + "| a | in progress | local |\n");
  assert.equal(run("old").complete, true);
});

void test("unclaimed checkouts stay unknown even when a complete export is empty", (t) => {
  const fx = fixture(t);
  fx.exportSessions([]);
  const { snapshot } = probe(fx);
  assert.equal(snapshot.complete, true);
  assert.equal(snapshot.unclaimed, "unknown");
});

void test("ownership reports an unverified explicit binary as a contract failure", (t) => {
  const fx = fixture(t);
  fx.exportSessions([]);
  const binary = join(fx.root, "unverified");
  fx.env.AO_SWARMREADY_BIN = binary;
  writeFileSync(
    binary,
    '#!/bin/sh\necho \'{"schema":1,"ok":true,"data":{"ownership":{"schema":1,"closedRoot":true,"checkoutPin":true,"unclaimed":["unknown","clear"]}}}\'\n',
    { mode: 0o700 },
  );
  const { snapshot, stderr } = probe(fx);
  assert.equal(snapshot.complete, false);
  assert.ok(stderr.includes("no verifiable version"), stderr);
  assert.deepEqual(snapshot.sources[0], { id: "swarmready-contract", status: "failed" });
});
