// Conflicting author receipts along a delta history: land-check never passes one Python holds on.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { findings, ref, setup } from "./full-range-fixture.process.test.ts";
import { cleanRow } from "./node-compositor-fixture.test.ts";

type Row = Record<string, unknown>;
const CONFLICT = "reconcile conflicting scope author receipts for the current range";

function fixture(t: TestContext, options: Row) {
  const policy = { max_rounds: 6, chain_automatic_merges: false, ...options };
  const fx = setup(t, "- Review-options: " + JSON.stringify(policy) + "\n");
  const review = (run: string, head: string, extra: Row = {}): Row => ({
    ...cleanRow(ref, fx.base, head, run),
    ...extra,
  });
  const conflict = (head: string): Row[] =>
    ["alpha", "beta"].map((model) => ({
      event: "implementation",
      role: "implementer",
      repo: "demo",
      model,
      ref,
      base: fx.base,
      head,
    }));
  return { ...fx, review, conflict };
}
type Fixture = ReturnType<typeof fixture>;

/** Two reviews, then a head that only an allowed text file or an automatic merge separates. */
const CARRIES: readonly [string, Row, (fx: Fixture) => void][] = [
  ["a text-only commit", { text_only_paths: ["doc.md"] }, (fx) => void fx.commit("doc.md")],
  [
    "an automatic merge",
    {},
    (fx) => {
      const here = fx.git("rev-parse", "HEAD");
      fx.git("checkout", "-q", "--detach", fx.base);
      const side = fx.commit("side");
      fx.git("checkout", "-q", "--detach", here);
      fx.git("merge", "-q", "--no-ff", side, "-m", "merge");
      fx.git("update-ref", "refs/remotes/origin/main", side);
    },
  ],
];

for (const [carry, options, step] of CARRIES)
  for (const at of ["predecessor", "last reviewed head"])
    void test(`a conflict on the ${at} behind ${carry} is not passed`, (t) => {
      const fx = fixture(t, options);
      const two = fx.commit("a");
      step(fx);
      const base = carry === "an automatic merge" ? fx.git("rev-parse", "HEAD^2") : fx.base;
      const rows = [
        ...fx.conflict(at === "predecessor" ? fx.head : two),
        fx.review("one", fx.head),
        fx.review("two", two, { delta_from: fx.head }),
      ];
      const { actual, py } = fx.run(rows, base);
      assert.equal(py.exitCode, 3, py.stdout + py.stderr);
      assert.ok(py.stdout.includes(CONFLICT), py.stdout);
      if (actual.status !== "defer") assert.deepEqual(actual, { status: "handled", ...py });
    });

void test("a conflict on a branch the text-only history left behind still passes", (t) => {
  const fx = fixture(t, { text_only_paths: ["doc.md"] });
  fx.git("checkout", "-q", "--detach", fx.base);
  const gone = fx.commit("gone");
  fx.git("checkout", "-q", "--detach", fx.head);
  const two = fx.commit("a");
  const rows = [
    ...fx.conflict(gone),
    fx.review("one", fx.head),
    fx.review("two", two, { delta_from: fx.head }),
    fx.review("gone", gone),
  ];
  fx.parity(rows, 0, fx.base, "pass the receipt");
});

void test("a conflict beside a finding of the same history is not passed", (t) => {
  const fx = fixture(t, {});
  const two = fx.commit("a");
  const rows = [
    ...fx.conflict(fx.head),
    fx.review("one", fx.head, findings),
    fx.review("two", two, { delta_from: fx.head, resolves: ["one"] }),
  ];
  const { actual, py } = fx.run(rows);
  assert.ok(py.stdout.includes(CONFLICT), py.stdout);
  if (actual.status !== "defer") assert.deepEqual(actual, { status: "handled", ...py });
});
