import assert from "node:assert/strict";
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { observationOnly } from "../shared/observation-row.ts";
import { capFixture, type Row } from "./cap-landing-fixture.test.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { ref } from "./full-range-fixture.process.test.ts";
import { cleanRow, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";

// Python compares every row with the landed pull request, whatever its event.
const REPO = "github.com/org/demo";
const OTHER = "github.com/org/other";
const REASON = "unverified ref identity";
const CLEAN = "github.com-org-demo#7";
const FLAT = "https:-github.com-org-demo-pull-7";
const pr = (item_id: string, repo = REPO, proof: Row = { fetch: repo }): Row => ({
  version: 1,
  kind: "pr",
  authority: "github.com",
  repo_path: repo.slice("github.com/".length),
  item_id,
  proof,
});
const claim = (item_id: string): Row => ({
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id,
  claim: REPO,
});
const PICKS =
  "select select-receipt select-floor dispatch-check dispatch implementation complete self-review " +
  "failure escalate friction";
// Unknown and later events take the same path as the listed ones.
const EVENTS = (PICKS + " retro merge-review-chain handback-receipt later-event").split(" ");

type Fixture = ReturnType<typeof capFixture>;
/** The two histories that approve a landing at the cap. */
const HISTORIES: Record<string, (fx: Fixture) => Row[]> = {
  "two clean rounds": (fx) => fx.rounds(2),
  "a final land": (fx) => [
    ...fx.rounds(2),
    fx.cap({ worker_run: "final" }),
    { ...fx.first, run_id: "final", cap_decision: "land" },
  ],
};
const row = (fx: Fixture, event: string, extra: Row): Row => ({
  event,
  repo: "demo",
  ref,
  base: fx.base,
  head: fx.head,
  implementer: "alpha",
  run_id: "author",
  ...extra,
});

/** Defers, except an unproven observation: the engine passes over it where Python holds (#908). */
function checked(fx: Fixture, rows: Row[]): void {
  if (!observationOnly(rows[0])) return fx.defers(rows, REASON);
  assert.equal(fx.native(rows).actual.status, "handled", JSON.stringify(rows[0]));
}

for (const [name, history] of Object.entries(HISTORIES)) {
  void test("another label whose identity names the subject defers: " + name, (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    for (const event of EVENTS)
      for (const label of ["foo", undefined, "PR-8", "PR-7"])
        for (const id of [pr("7"), claim("7")])
          checked(fx, [row(fx, event, { ref: label, ref_identity: id }), ...history(fx)]);
  });

  void test("an own label whose identity does not verify the subject defers: " + name, (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    for (const event of EVENTS)
      for (const label of [ref, CLEAN, FLAT])
        for (const id of [pr("8"), claim("7"), pr("7", OTHER), null, "x"])
          checked(fx, [row(fx, event, { ref: label, ref_identity: id }), ...history(fx)]);
  });

  void test("Python holds the approvals that defer: " + name, (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    const hold = (event: string, extra: Row, reason = "correct-identity") => {
      const { reason: deferred, py } = fx.compare([row(fx, event, extra), ...history(fx)]);
      assert.equal(deferred, REASON);
      assert.equal(py.exitCode, 3, event + py.stdout);
      assert.ok(py.stdout.includes(reason), py.stdout);
    };
    for (const event of ["select", "complete", "implementation"]) {
      hold(event, { ref: "foo", ref_identity: pr("7") });
      hold(event, { ref: undefined, ref_identity: claim("7") });
    }
    hold("friction", { ref_identity: pr("8") });
    hold("friction", { ref_identity: pr("7"), repo: "other" }, "name the canonical project");
    // Without a stored identity the label alone can name the subject.
    for (const event of ["friction", "complete"]) hold(event, { ref: "PR-7" });
  });
}

for (const event of PICKS.split(" "))
  void test("a verified own row stays native: " + event, (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    for (const label of [ref, CLEAN])
      fx.parity([row(fx, event, { ref: label, ref_identity: pr("7") }), ...fx.rounds(2)], 0);
  });

void test("a verified identity without a label prints Python's advisory", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  for (const event of ["select", "complete", "implementation", "friction"]) {
    const unnamed = row(fx, event, { ref: undefined, ref_identity: pr("7") });
    const { reason, py } = fx.compare([unnamed, ...fx.rounds(2)]);
    assert.equal(reason, REASON);
    assert.ok(py.stdout.includes("current=distinct shadow=same"), py.stdout);
  }
});

void test("a row that cannot name the subject stays native", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const skill = { ref: "PR-7", component: "skill:agent-orchestration" };
  const foreign = { event: "friction", repo: "other", ref: "PR-7", note: "n" };
  for (const rows of [
    [row(fx, "select", { ref: REPO + "#8", ref_identity: pr("8") })],
    [row(fx, "complete", { ref: "foo", ref_identity: pr("8") })],
    [row(fx, "friction", { ref: "github.com-org-demo#8", ref_identity: pr("8") })],
    [row(fx, "friction", { ref: undefined })],
    [row(fx, "friction", skill), foreign],
  ])
    fx.parity([...rows, ...fx.rounds(2)], 0);
});

void test("alternate rows defer before the lock file exists", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  for (const event of ["select", "implementation", "complete", "self-review"]) {
    const own = row(fx, event, { ref: FLAT });
    fx.defers([...fx.rounds(1), { ...own, ref_identity: pr("8") }], REASON);
    fx.defers([...fx.rounds(1), own], "complex ref");
    fx.defers([...fx.rounds(1), { ...own, ref: REPO + "#%37" }], "complex ref");
    const linked = { ...own, ref: REPO + "#8", linked_issues: [ref] };
    fx.defers([...fx.rounds(1), linked], "complex ref");
  }
  const round = { ...fx.first, run_id: "alternate", linked_issues: [ref] };
  fx.defers([...fx.rounds(1), { ...round, ref: REPO + "#8" }], "complex ref");
});

void test("an alternate row does not change a landing without a review", (t) => {
  const fx = capFixture(t, { max_rounds: 2 });
  const { py } = fx.compare([row(fx, "select", { ref: REPO + "#8", linked_issues: [ref] })]);
  assert.equal(py.exitCode, 3);
});

void test("a foreign complex review for a different item stays native", (t) => {
  const fx = capFixture(t);
  const foreign = {
    ...fx.first,
    run_id: "foreign",
    repo: "other",
    ref: OTHER + "#8",
    linked_issues: [ref],
  };
  fx.parity([foreign, ...fx.rounds(1)], 0);
});

for (const label of ["PR-7", "#7", "7", "007", "#007"])
  for (const count of [1, 3])
    void test(`local numeric ref ${label} with ${count} clean rounds matches Python (or defers at cap)`, (t) => {
      const fx = capFixture(t);
      const assets = fx.args[fx.args.indexOf("--assets") + 1] as string;
      fx.args.splice(
        0,
        fx.args.length,
        "--ref",
        label,
        "--repo",
        fx.repo,
        "--base",
        fx.base,
        "--head",
        fx.head,
        "--risk",
        "low",
        "--ledger",
        fx.ledger,
        "--assets",
        assets,
      );
      if (count === 1) {
        fx.parity(fx.rounds(count, { ref: label }), 0, "advisory: " + label);
        return;
      }
      const { actual, py } = fx.run(fx.rounds(count, { ref: label }));
      assert.equal(py.exitCode, 3, py.stdout);
      assert.ok(py.stdout.includes("review-round --cap"), py.stdout);
      assert.equal(actual.status, "defer");
    });

void test("an inferred checkout rejects a second repository sharing the same commits", (t) => {
  const fx = makeRepoFixture("## Orchestration\n- Land: squash merge\n");
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const cwd = join(fx.dir, "demo");
  renameSync(fx.repo, cwd);
  const ledger = join(fx.dir, "ledger.jsonl");
  const own = cleanRow("task", fx.base, fx.head, "own");
  const rows = [own, { ...own, run_id: "foreign", repo: "other" }];
  const before = rows.map((entry) => JSON.stringify(entry) + "\n").join("");
  writeFileSync(ledger, before);
  const files = readdirSync(fx.dir);
  const args = [
    "--ref",
    "task",
    "--repo",
    cwd,
    "--base",
    fx.base,
    "--head",
    fx.head,
    "--risk",
    "low",
    "--ledger",
    ledger,
    "--assets",
    fx.assets,
  ];
  const actual = landCheckCmd(args, { cwd, env: fx.env });
  const after = readdirSync(fx.dir);
  const contents = readFileSync(ledger, "utf8");
  writeFileSync(ledger, before);
  const py = runPy(args, cwd, fx.env);
  assert.equal(py.exitCode, 3, py.stdout);
  assert.ok(py.stdout.includes("name the canonical project"), py.stdout);
  assert.equal(actual.status, "defer", JSON.stringify(actual));
  assert.deepEqual(after, files);
  assert.equal(contents, before);
});

for (const field of ["delta_from", "resolves"])
  void test("an unmapped legacy review defers before locking with " + field, (t) => {
    const fx = capFixture(t);
    const legacy = { ...fx.first, ref: "org-Demo#7", run_id: "legacy" };
    const canonical = { ...fx.first, [field]: field === "delta_from" ? fx.base : ["legacy"] };
    const { actual, py } = fx.run([legacy, canonical]);
    assert.equal(py.exitCode, field === "delta_from" ? 3 : 0, py.stdout);
    assert.equal(actual.status, "defer");
  });
