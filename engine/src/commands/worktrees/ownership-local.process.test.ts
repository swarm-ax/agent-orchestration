import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { fixture, type Snapshot } from "./ownership-fixture.test.ts";
import { planBytes } from "./ownership-local.ts";

const head = "c".repeat(40);
const prRef = { authority: "example.test", repo_path: "owner/repo", kind: "pr", item_id: "7" };
const writeLedger = (file: string, rows: object[]) =>
  writeFileSync(file, rows.map((row) => JSON.stringify(row) + "\n").join(""));
const reviewers: [string, object[]][] = [
  [
    "select-receipt and dispatch-check",
    [
      { event: "select-receipt", role: "reviewer", run_id: "r", head, ref_identity: prRef },
      { event: "dispatch-check", run_id: "r", ref_identity: prRef },
    ],
  ],
  ["review-cap", [{ event: "review-cap", worker_run: "r", head, ref_identity: prRef }]],
];
for (const [label, opening] of reviewers) {
  const fixtureFor = (t: TestContext) => {
    const fx = fixture(t);
    fx.git("remote", "add", "origin", "https://example.test/owner/repo.git");
    return fx;
  };
  const claim = {
    owner_ref: "r",
    state: "active",
    pr: { forge: "example.test", repo: "example.test/owner/repo", id: "7", head_sha: head },
  };
  const claims = (output: string) => (JSON.parse(output) as Snapshot).claims;

  void test(`ownership keeps a reviewer from ${label} active until its review-round`, (t) => {
    const fx = fixtureFor(t);
    writeLedger(fx.ledger, opening);
    assert.ok(claims(fx.orch()).length > 0);
    for (const outcome of ["quota", "incomplete"]) {
      writeLedger(fx.ledger, [
        ...opening,
        { event: "complete", run_id: "r", outcome, ref_identity: prRef },
      ]);
      assert.deepEqual(claims(fx.orch())[0], claim);
    }
  });

  void test(`ownership closes a reviewer from ${label} once review-round arrives`, (t) => {
    const fx = fixtureFor(t);
    writeLedger(fx.ledger, [
      ...opening,
      { event: "review-round", run_id: "r", head, ref_identity: prRef },
    ]);
    assert.deepEqual(claims(fx.orch()), []);
  });
}

const receiptRow = { event: "select-receipt", role: "reviewer", head, ref_identity: prRef };
const lifecycles: [string, object[]][] = [
  [
    "one ID",
    [
      { ...receiptRow, run_id: "w" },
      { event: "dispatch-check", run_id: "w", ref_identity: prRef },
    ],
  ],
  [
    "a linked selection ID",
    [
      { ...receiptRow, run_id: "s" },
      { event: "select", run_id: "s", worker_run: "w", role: "reviewer", ref_identity: prRef },
      { event: "dispatch-check", run_id: "w", ref_identity: prRef },
    ],
  ],
  [
    "a role recorded only on complete",
    [{ event: "dispatch-check", run_id: "w", head, ref_identity: prRef }],
  ],
];
for (const [label, opening] of lifecycles) {
  void test(`ownership runs open, pause and verdict for a reviewer with ${label}`, (t) => {
    const fx = fixture(t);
    fx.git("remote", "add", "origin", "https://example.test/owner/repo.git");
    const owners = () =>
      (JSON.parse(fx.orch()) as Snapshot).claims.map((c) => (c as { owner_ref: string }).owner_ref);
    writeLedger(fx.ledger, opening);
    assert.ok(owners().includes("w"));
    const pause = {
      event: "complete",
      run_id: "w",
      role: "reviewer",
      outcome: "quota",
      ref_identity: prRef,
    };
    for (const outcome of ["quota", "incomplete"]) {
      writeLedger(fx.ledger, [...opening, { ...pause, outcome }]);
      assert.ok(owners().includes("w"), outcome);
    }
    writeLedger(fx.ledger, [
      ...opening,
      pause,
      { event: "review-round", run_id: "w", head, ref_identity: prRef },
    ]);
    assert.deepEqual(owners(), []);
  });
}

for (const outcome of ["ok", "rework", "quota", "failed", "cancelled", "closed", "abandoned"]) {
  void test(`ownership closes an implementer run completed as ${outcome}`, (t) => {
    const fx = fixture(t);
    writeLedger(fx.ledger, [
      { event: "dispatch-check", repo: "repo", run_id: "r", path: fx.repo },
      { event: "complete", repo: "repo", run_id: "r", outcome },
    ]);
    const output = JSON.parse(fx.orch()) as Snapshot;
    assert.equal(output.complete, true);
    assert.deepEqual(output.claims, []);
  });
}

void test("ownership stays incomplete for a live dispatch without a locator", (t) => {
  const fx = fixture(t);
  writeLedger(fx.ledger, [
    { event: "select-receipt", repo: "repo", run_id: "s" },
    { event: "select", repo: "repo", run_id: "s", worker_run: "w", role: "implementer" },
    { event: "dispatch-check", repo: "repo", run_id: "w" },
  ]);
  const run = spawnOrch(fx);
  assert.equal((JSON.parse(run.stdout) as Snapshot).complete, false);
  assert.ok(run.stderr.includes(`ledger: ${fx.ledger}:1: open attempt w has no`), run.stderr);
  fx.exportSessions([]);
  const empty = JSON.parse(fx.orch("--sessions-file", fx.sessions)) as Snapshot;
  assert.equal(empty.complete, false);
});

void test("ownership omits an unlocated attempt only when the sessions export covers it", (t) => {
  const fx = fixture(t);
  writeLedger(fx.ledger, [
    { event: "dispatch-check", repo: "repo", run_id: "w" },
    { event: "review-round", repo: "repo", run_id: "recorded-only", path: fx.repo },
    { event: "review-cap", repo: "repo", head },
    { event: "dispatch-check", repo: "repo", run_id: "live", path: fx.repo },
  ]);
  fx.exportSessions([{ id: "w", state: "waiting", path: fx.repo }]);
  const run = spawnOrch(fx, "--sessions-file", fx.sessions);
  const output = JSON.parse(run.stdout) as Snapshot;
  assert.equal(output.complete, true);
  assert.deepEqual(output.claims, [
    { owner_ref: "live", state: "active", path: fx.repo },
    { owner_ref: "w", state: "active", path: fx.repo },
  ]);
  assert.ok(run.stderr.includes("unlocated_omitted=1 "), run.stderr);
});

void test("ownership does not let a finished session cover an unlocated reviewer", (t) => {
  const fx = fixture(t);
  fx.exportSessions([{ id: "w", state: "completed", settled: true }]);
  const covered = () => (JSON.parse(fx.orch("--sessions-file", fx.sessions)) as Snapshot).complete;
  writeLedger(fx.ledger, [{ event: "dispatch-check", repo: "repo", run_id: "w" }]);
  assert.equal(covered(), true);
  writeLedger(fx.ledger, [
    { event: "dispatch-check", repo: "repo", run_id: "w", role: "reviewer" },
  ]);
  assert.equal(covered(), false);
});

void test("ownership names the ledger line of an attempt it cannot verify", (t) => {
  const fx = fixture(t);
  writeLedger(fx.ledger, [
    { event: "select-receipt", repo: "repo", run_id: "a" },
    { event: "dispatch-check", repo: "repo", run_id: "b", path: "relative" },
  ]);
  const run = spawnOrch(fx);
  assert.equal((JSON.parse(run.stdout) as Snapshot).complete, false);
  assert.ok(run.stderr.includes(`ledger: ${fx.ledger}:2: invalid ownership path`), run.stderr);
});

void test("ownership names the ledger line carrying the invalid locator", (t) => {
  const fx = fixture(t);
  writeLedger(fx.ledger, [
    { event: "dispatch-check", repo: "repo", run_id: "b", path: fx.repo },
    { event: "dispatch-check", repo: "repo", run_id: "b", path: "relative" },
  ]);
  const run = spawnOrch(fx);
  assert.ok(run.stderr.includes(`ledger: ${fx.ledger}:2: invalid ownership path`), run.stderr);
});

function spawnOrch(fx: ReturnType<typeof fixture>, ...args: string[]) {
  return spawnSync(
    resolve(import.meta.dirname, "../../../../bin/orch"),
    ["worktrees", "ownership", "--repo-dir", fx.repo, "--json", ...args],
    { env: fx.env, encoding: "utf8" },
  );
}

const table = (rows: string) =>
  `## Current state\n| ID | State | Branch |\n| --- | --- | --- |\n${rows}`;

void test("ownership admits idle items without a locator and keeps the located ones", (t) => {
  const fx = fixture(t);
  writeFileSync(
    join(fx.plans, "p.md"),
    table("| a | pending | |\n| b | blocked | |\n| c | needs owner | |\n| d | pending | owned |\n"),
  );
  const output = JSON.parse(fx.orch()) as Snapshot;
  assert.equal(output.complete, true);
  assert.deepEqual(output.claims, [
    { owner_ref: "d", state: "active", branch: "refs/heads/owned" },
  ]);
});

for (const [label, row, receipt] of [
  ["in progress", "| a | in progress | |\n", false],
  ["in an unknown state", "| a | someday | |\n", false],
  ["pending but dispatched", "| a | pending | |\n", true],
] as const) {
  void test(`ownership needs a locator for an item ${label}`, (t) => {
    const fx = fixture(t);
    const plan = join(fx.plans, "p.md");
    writeFileSync(plan, table(row));
    if (receipt)
      writeFileSync(
        plan + ".dispatch.json",
        JSON.stringify({
          ["launch-" + "a".repeat(32)]: { item: "a", step: "implement", state: "running" },
        }),
      );
    const run = spawnOrch(fx);
    assert.equal((JSON.parse(run.stdout) as Snapshot).complete, false);
    assert.ok(run.stderr.includes(`plans: ${plan}:4: active item a has no`), run.stderr);
    fx.exportSessions([]);
    assert.equal((JSON.parse(fx.orch("--sessions-file", fx.sessions)) as Snapshot).complete, false);
  });
}

void test("ownership reports every incomplete plan by file and line", (t) => {
  const fx = fixture(t);
  writeFileSync(join(fx.plans, "a.md"), table("| ok | pending | |\n|  | pending | |\n"));
  writeFileSync(join(fx.plans, "b.md"), "# B\n<!-- orch:items:start -->\n");
  const run = spawnOrch(fx);
  assert.equal((JSON.parse(run.stdout) as Snapshot).complete, false);
  assert.ok(run.stderr.includes(`${join(fx.plans, "a.md")}:5: Invalid Items table`), run.stderr);
  assert.ok(run.stderr.includes(`${join(fx.plans, "b.md")}:2: Invalid Items table`), run.stderr);
});

void test("ownership ignores a report that only quotes a table marker", (t) => {
  const fx = fixture(t);
  writeFileSync(join(fx.plans, "report.md"), "Found `<!-- orch:items:broken -->` here.\n");
  assert.equal((JSON.parse(fx.orch()) as Snapshot).complete, true);
});

for (const marker of ["<!-- orch:items:stats -->", "  <!-- orch:items:ends -->"]) {
  void test(`ownership rejects the standalone marker ${marker.trim()}`, (t) => {
    const fx = fixture(t);
    const plan = join(fx.plans, "p.md");
    writeFileSync(
      plan,
      `## Current status\n${marker}\n| ID | State | Branch |\n| --- | --- | --- |\n| a | in progress | live |\n`,
    );
    const run = spawnOrch(fx);
    assert.equal((JSON.parse(run.stdout) as Snapshot).complete, false);
    assert.ok(run.stderr.includes(`plans: ${plan}:2: Invalid Items table`), run.stderr);
  });
}

void test("ownership ignores markers inside code blocks", (t) => {
  const fx = fixture(t);
  writeFileSync(
    join(fx.plans, "report.md"),
    "```\n<!-- orch:items:stats -->\n```\n\n    <!-- orch:items:ends -->\n",
  );
  assert.equal((JSON.parse(fx.orch()) as Snapshot).complete, true);
});

void test("ownership names the Items row, not an earlier table with the same ID", (t) => {
  const fx = fixture(t);
  const plan = join(fx.plans, "p.md");
  writeFileSync(plan, `| Note |\n| --- |\n| a |\n\n${table("| a | in progress | |\n")}`);
  const run = spawnOrch(fx);
  assert.ok(run.stderr.includes(`plans: ${plan}:8: active item a has no`), run.stderr);
});

void test("ownership follows this user's plan symlinks and rejects unsafe ones", (t) => {
  const fx = fixture(t);
  const target = join(fx.root, "evidence.md");
  const link = join(fx.plans, "linked.md");
  writeFileSync(target, table("| a | pending | owned |\n"), { mode: 0o600 });
  symlinkSync(target, link);
  const output = JSON.parse(fx.orch()) as Snapshot;
  assert.equal(output.complete, true);
  assert.deepEqual(output.claims, [
    { owner_ref: "a", state: "active", branch: "refs/heads/owned" },
  ]);
  const uid = process.getuid?.() ?? 0;
  assert.throws(
    () => planBytes(link, uid + 1),
    (error: Error) => error.message.startsWith("unsafe plan symlink"),
  );
  chmodSync(target, 0o666);
  assert.equal((JSON.parse(fx.orch()) as Snapshot).complete, false);
  rmSync(target);
  assert.equal((JSON.parse(fx.orch()) as Snapshot).complete, false);
  mkdirSync(target);
  assert.equal((JSON.parse(fx.orch()) as Snapshot).complete, false);
});
