// Delta histories that Python holds: land-check holds with the same text or defers before a replay.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { findings, ref, setup } from "./full-range-fixture.process.test.ts";
import { cleanRow } from "./node-compositor-fixture.test.ts";

type Row = Record<string, unknown>;
type Fixture = ReturnType<typeof fixture>;
type Case = { name: string; shows: string; options?: Row; rows: (fx: Fixture) => Row[] };
const followUp = { result: "findings", finding_classes: { "follow-up": 1 } };

function fixture(t: TestContext, options: Row = {}) {
  const policy = { max_rounds: 6, chain_automatic_merges: false, ...options };
  const fx = setup(t, "- Review-options: " + JSON.stringify(policy) + "\n");
  const review = (run: string, head: string, extra: Row = {}, base = fx.base): Row => ({
    ...cleanRow(ref, base, head, run),
    ...extra,
  });
  const at = (sha: string) => fx.git("checkout", "-q", "--detach", sha);
  const edit = (file: string, text: string) => {
    writeFileSync(fx.repo + "/" + file, text);
    fx.git("add", file);
    fx.git("commit", "-qm", "edit");
    return fx.git("rev-parse", "HEAD");
  };
  /** Two receipts for one range that name different authors. */
  const conflict = (head: string): Row[] =>
    ["alpha", "beta"].map((model) => {
      const scope = { repo: "demo", ref, base: fx.base, head };
      return { event: "implementation", role: "implementer", model, ...scope };
    });
  /** A review, a finding on the same head, its fix, and a clean delta from the fix to `last`. */
  const fixed = (two: string, last: string, first = true) => [
    ...(first ? [review("one", fx.head)] : []),
    review("bad", fx.head, findings),
    review("fix", two, { delta_from: fx.head, resolves: ["bad"] }),
    review("last", last, { delta_from: two }),
  ];
  /** A person merges a conflicting side after the fix. */
  const manual = () => {
    const two = edit("shared", "ours\n");
    at(fx.base);
    const side = edit("shared", "theirs\n");
    at(two);
    fx.git("merge", "-q", "--no-ff", "-X", "ours", side, "-m", "merge");
    return [two, fx.git("rev-parse", "HEAD")] as const;
  };
  return { ...fx, review, at, edit, conflict, fixed, manual };
}

/** Only the author reviewed the landing range, whose receipts disagree. */
const authorOnly = (fx: Fixture, two: string, last: string): Row[] => [
  ...fx.conflict(last),
  fx.review("minor", fx.head, followUp),
  fx.review("full", two),
  fx.review("fix", two, { resolves: ["minor"] }),
  fx.review("self", last, { role: "implementer" }),
];
const CONFLICT = "reconcile conflicting scope author receipts for the current range";
const cases: Case[] = [
  {
    name: "a merge that a person resolved after the fix",
    shows: "review findings: bad",
    rows: (fx) => fx.fixed(...fx.manual()),
  },
  {
    name: "a commit after a merge that a person resolved after the fix",
    shows: "review findings: bad",
    rows: (fx) => fx.fixed(fx.manual()[0], fx.commit("b")),
  },
  {
    name: "a landing head beside the fix",
    shows: "review findings: bad",
    rows: (fx) => {
      const two = fx.commit("a");
      fx.at(fx.head);
      return fx.fixed(two, fx.commit("b"));
    },
  },
  {
    name: "conflicting receipts on a text-only head that only its author reviewed",
    shows: CONFLICT,
    options: { text_only_paths: ["doc.md"], block_followups_before_cap: false },
    rows: (fx) => authorOnly(fx, fx.commit("a"), fx.commit("doc.md")),
  },
  {
    name: "conflicting receipts on an empty commit that only its author reviewed",
    shows: CONFLICT,
    options: { block_followups_before_cap: false },
    rows: (fx) => {
      const two = fx.commit("a");
      fx.git("commit", "-q", "--allow-empty", "-m", "empty");
      return authorOnly(fx, two, fx.git("rev-parse", "HEAD"));
    },
  },
];
for (const { name, shows, options, rows } of cases)
  void test(`never passes: ${name}`, (t) => {
    const fx = fixture(t, options);
    const { actual, py } = fx.run(rows(fx));
    assert.equal(py.exitCode, 3, py.stdout + py.stderr);
    assert.ok(py.stdout.includes(shows), py.stdout);
    if (actual.status !== "defer") assert.deepEqual(actual, { status: "handled", ...py });
  });

void test("a fix that linear commits follow still passes", (t) => {
  const fx = fixture(t);
  fx.parity(fx.fixed(fx.commit("a"), fx.commit("b")), 0, fx.base, "pass the receipt");
});

void test("a fix of the first review beside the landing head agrees with Python", (t) => {
  const fx = fixture(t);
  const two = fx.commit("a");
  fx.at(fx.head);
  const { actual, py } = fx.run(fx.fixed(two, fx.commit("b"), false));
  if (actual.status !== "defer") assert.deepEqual(actual, { status: "handled", ...py });
});

/** Upstream makes a change of the branch too, so only a replay compares the ranges across it. */
function shared(fx: Fixture) {
  fx.at(fx.base);
  fx.edit("early", "one\n");
  const two = fx.edit("shared", "same\n");
  fx.at(fx.base);
  const up = fx.edit("shared", "same\n");
  const other = fx.commit("other");
  fx.at(up);
  return { two, up, other, rebased: fx.edit("early", "one\n") };
}
// The fixture fails a call that replays and then defers. The range matcher needs no replay here.
void test("a predecessor that only a replay compares with the landing defers before it", (t) => {
  const fx = fixture(t);
  const { two, up, other, rebased } = shared(fx);
  const rows = [
    fx.review("one", two, {}, up),
    fx.review("other", other, {}, up),
    fx.review("last", rebased, { ...findings, delta_from: two }, up),
  ];
  const reason = "contained recovery target";
  assert.deepEqual(fx.native(rows, up).actual, { status: "defer", reason });
});
void test("a finding of another base that only a replay compares defers before it", (t) => {
  const fx = fixture(t);
  const { two, up, rebased } = shared(fx);
  const last = fx.edit("early", "two\n");
  const rows = [
    fx.review("old", two, findings),
    fx.review("one", rebased, {}, up),
    fx.review("last", last, { delta_from: rebased }, up),
  ];
  const reason = "cross-base delta";
  assert.deepEqual(fx.native(rows, up).actual, { status: "defer", reason });
});
void test("a rebased fix that the range matcher can only replay defers before it", (t) => {
  const fx = fixture(t);
  const { two, up, other, rebased } = shared(fx);
  const rows = [
    fx.review("other", other, {}, up),
    fx.review("one", two, findings, up),
    fx.review("fix", rebased, { delta_from: two, resolves: ["one"] }, up),
  ];
  const reason = "replay of a rewritten delta";
  assert.deepEqual(fx.native(rows, up).actual, { status: "defer", reason });
});

for (const position of ["predecessor", "before", "after", "late", "two"] as const) {
  void test("a blocking delta inherits findings in ledger order: " + position, (t) => {
    const fx = fixture(t, { max_rounds: 20 });
    const middle = fx.commit("middle");
    const prior = fx.commit("prior");
    const tip = fx.commit("tip");
    const start = fx.review("start", fx.head);
    const earlier = fx.review("earlier", middle, findings);
    const predecessor = fx.review("prior", prior, { delta_from: fx.head, ...findings });
    const last = fx.review("last", tip, { delta_from: prior, ...findings });
    const full = fx.review("prior", prior);
    const rows = {
      predecessor: [start, predecessor, last],
      before: [start, earlier, full, last],
      after: [start, full, earlier, last],
      late: [start, predecessor, last, earlier],
      two: [start, earlier, predecessor, last],
    }[position];
    const { actual, py, saved, expected } = fx.run(rows);
    assert.equal(py.exitCode, 3, py.stdout);
    assert.equal(expected, null);
    assert.equal(saved, null);
    assert.deepEqual(actual, { status: "handled", ...py });
  });
}

void test("a later full review may supersede a contained finding", (t) => {
  const fx = fixture(t);
  const prior = fx.commit("prior");
  const tip = fx.commit("tip");
  const rows = [
    fx.review("prior", prior),
    fx.review("earlier", fx.head, findings),
    fx.review("again", prior),
    fx.review("last", tip, { delta_from: prior, ...findings }),
  ];
  const reason = "finding outside delta history";
  assert.deepEqual(fx.native(rows, fx.base).actual, { status: "defer", reason });
});

for (const position of ["prior", "same", "late prior", "late same", "self", "redesign"]) {
  void test("a blocking clean full review can supersede findings: " + position, (t) => {
    const fx = fixture(t, { max_rounds: 20, block_followups_before_cap: true });
    const prior = fx.commit("prior");
    const tip = fx.commit("tip");
    const earlier = fx.review("earlier", fx.head, findings);
    const onPrior = position.endsWith("prior");
    const extra =
      position === "redesign"
        ? { carb_decision: "redesign-required" }
        : { finding_classes: { "follow-up": 1 } };
    const again = fx.review("again", onPrior ? prior : fx.head, extra);
    const last = fx.review("last", tip, { delta_from: prior, ...findings });
    const rows = [fx.review("prior", prior)];
    if (position !== "self") rows.push(earlier);
    rows.push(...(position.startsWith("late") ? [last, again] : [again, last]));
    const { actual, py, saved } = fx.run(rows);
    assert.equal(py.exitCode, 3, py.stdout + py.stderr);
    const runs = py.stdout
      .split("\n")
      .filter((line) => line.startsWith("review findings: "))
      .map((line) => line.split(" ")[2]);
    assert.deepEqual(runs, onPrior ? ["again", "last"] : ["last"], py.stdout);
    assert.equal(saved, null);
    assert.deepEqual(actual, { status: "defer", reason: "finding outside delta history" });
  });
}

void test("contained blocking deltas require an indexed finding, unlike direct predecessors", (t) => {
  const fx = fixture(t, { max_rounds: 20, block_followups_before_cap: true });
  const prior = fx.commit("prior");
  const tip = fx.commit("tip");
  const redesign = { carb_decision: "redesign-required" };
  const follow = { finding_classes: { "follow-up": 1 } };
  const start = fx.review("r0", fx.head);
  for (const [inner, last, linked] of [
    [redesign, redesign, false],
    [follow, follow, false],
    [redesign, follow, false],
    [follow, redesign, false],
    [redesign, findings, false],
    [follow, follow, true],
  ] as const) {
    const rows = [
      start,
      fx.review("r1", prior, { delta_from: fx.head, ...inner }),
      fx.review("r2", tip, { delta_from: linked ? prior : fx.head, ...last }),
    ];
    const { actual, py, saved, written } = fx.run(rows);
    const indexed = last === findings;
    assert.equal(py.exitCode, 3, py.stdout);
    assert.equal(py.stdout.includes("review findings: r1"), indexed || linked, py.stdout);
    assert.ok(py.stdout.includes("review findings: r2"), py.stdout);
    assert.equal(saved, null);
    if (actual.status === "defer") assert.equal(written, "");
    assert.deepEqual(
      actual,
      indexed || linked
        ? { status: "handled", ...py }
        : { status: "defer", reason: "finding outside delta history" },
    );
  }
});
void test("a scoped reviewer requiring a catalog defers before predecessor replay", (t) => {
  const fx = fixture(t);
  const base = fx.edit("shared", "base\n");
  const old = fx.edit("shared", "old\n");
  fx.at(base);
  const up = fx.edit("shared", "up\n");
  const prior = fx.edit("shared", "changed\n");
  const last = fx.edit("shared", "later\n");
  const rows = [
    { ...fx.conflict(old)[0], base },
    fx.review("old", old, { ...findings, role: "reviewer" }, base),
    fx.review("one", prior, {}, up),
    fx.review("last", last, { delta_from: prior }, up),
  ];
  assert.deepEqual(fx.native(rows, up).actual, {
    status: "defer",
    reason: "scoped predecessor qualification",
  });
});
