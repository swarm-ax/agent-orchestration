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
void test("a predecessor that only a replay compares with the landing", (t) => {
  const fx = fixture(t);
  const { two, up, other, rebased } = shared(fx);
  const rows = [
    fx.review("one", two, {}, up),
    fx.review("other", other, {}, up),
    fx.review("last", rebased, { ...findings, delta_from: two }, up),
  ];
  fx.parity(rows, 3, up, "review findings: last");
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
void test("replay answers that differ from each other defer before any of them", (t) => {
  const fx = fixture(t);
  const { two, up, rebased } = shared(fx);
  const last = fx.edit("early", "two\n");
  fx.at(two);
  const wider = fx.commit("z");
  fx.at(last);
  // Only the first of the two reviews on the old commits matches the rebased predecessor.
  const rows = [
    fx.review("one", rebased, {}, up),
    fx.review("late", two, findings, up),
    fx.review("fix", wider, { resolves: ["late"] }, up),
    fx.review("last", last, { delta_from: rebased }, up),
  ];
  const reason = "finding outside delta history";
  assert.deepEqual(fx.native(rows, up).actual, { status: "defer", reason });
});

void test("65 reviews defer before replaying a deletion cherry-picked onto another base", (t) => {
  const fx = fixture(t, { max_rounds: 100 });
  const old = fx.commit("gone");
  fx.git("rm", "gone");
  fx.git("commit", "-qm", "delete");
  const deleted = fx.git("rev-parse", "HEAD");
  fx.at(old);
  const base = fx.commit("side");
  fx.git("cherry-pick", deleted);
  const rows = Array.from({ length: 65 }, (_, i) =>
    fx.review(String(i), deleted, i === 0 ? { delta_from: old } : {}, old),
  );
  assert.deepEqual(fx.native(rows, base).actual, { status: "defer", reason: "long delta history" });
});
void test("eleven reviews with a final delta stay native", (t) => {
  const fx = fixture(t, { max_rounds: 100 });
  const rows = Array.from({ length: 10 }, (_, i) => fx.review(String(i), fx.head));
  rows.push(fx.review("last", fx.commit("fix"), { delta_from: fx.head }));
  fx.parity(rows, 0);
});

void test("65 full reviews with empty resolutions stay native", (t) => {
  const fx = fixture(t, { max_rounds: 100 });
  fx.parity(
    Array.from({ length: 65 }, (_, i) => fx.review(String(i), fx.head, { resolves: [] })),
    0,
  );
});

void test("32 full reviews with 16 findings and 16 resolutions stay native", (t) => {
  const fx = fixture(t, { max_rounds: 100 });
  const fixed = fx.commit("fixed");
  const runs = Array.from({ length: 16 }, (_, i) => "finding" + String(i));
  fx.parity(
    [
      ...runs.map((run) => fx.review(run, fx.head, findings)),
      ...runs.map((run) => fx.review("fix-" + run, fixed, { resolves: [run] })),
    ],
    0,
  );
});

for (const shape of ["alternating", "rolling", "first"]) {
  for (const count of [6, 8, 10, 14]) {
    void test(`cached graph reads keep ${shape} fixes native at ${count} rounds`, (t) => {
      const fx = fixture(t, { max_rounds: 100, chain_automatic_merges: false });
      let head = fx.head;
      const rows = [fx.review("0", head, findings)];
      for (let i = 1; i < count; i++) {
        const delta_from = head;
        head = fx.commit("file" + String(i));
        const resolves = shape === "rolling" || (shape === "alternating" ? i % 2 === 1 : i === 1);
        const found = shape === "rolling" ? i < count - 1 : shape === "alternating" && !resolves;
        rows.push(
          fx.review(String(i), head, {
            delta_from,
            ...(resolves ? { resolves: [String(i - 1)] } : {}),
            ...(found ? findings : {}),
          }),
        );
      }
      fx.parity(rows, shape === "rolling" ? 3 : 0);
    });
  }
}

for (const [old, deltas] of [
  [5, 5],
  [4, 7],
  [5, 6],
] as const) {
  void test(`rebuilt branch with ${old} prior findings and ${deltas} deltas stays native`, (t) => {
    const fx = fixture(t, { max_rounds: 40 });
    const rows = Array.from({ length: old }, (_, i) =>
      fx.review("prior" + String(i), fx.commit("old" + String(i)), findings),
    );
    fx.at(fx.base);
    const base = fx.commit("upstream");
    let head = fx.commit("new");
    rows.push(fx.review("full", head, {}, base));
    for (let i = 1; i <= deltas; i++) {
      const delta_from = head;
      head = fx.commit("new" + String(i));
      const extra = i % 2 ? findings : { resolves: [String(i - 1)] };
      rows.push(fx.review(String(i), head, { delta_from, ...extra }, base));
    }
    fx.parity(rows, deltas % 2 ? 3 : 0, base);
  });
}
