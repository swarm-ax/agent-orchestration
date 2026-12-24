// #1737 R2: a --wait-checks queue whose first probe holds on a pending Сборка, which removes an
// older attempt's marker and sleeps, and whose second probe brings a required check named R, whose
// printability Python's Unicode version decides. The host's Python reads R printable (A); a name no
// Python reads printable stands for the Python that does not (B). Where A and B lead Python the same
// way the port matches it; where they part it holds on A, past the effect, instead of deferring.
// Both adapters, queued or merged, with the marker on disk or not, against the real
// `_execute_one_call`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { python } from "./base-world-harness.process.test.ts";
import { generator } from "./gh-harness.process.test.ts";
import { compare, github, UNSTABLE } from "./once-compare-harness.process.test.ts";
import type { Compared } from "./once-compare-harness.process.test.ts";
import { ONCE_CALLS, onceOperations } from "./once-harness.process.test.ts";
import type { OnceOp } from "./once-harness.process.test.ts";
import { RARE_NAME } from "./unicode-checks-harness.process.test.ts";

const ANSWERS = { A: RARE_NAME, B: "\u200b flaky e2e" } as const;
type Answer = keyof typeof ANSWERS;
const check = (name: string, status: string) => ({ name, required: true, status });
const S = check("Сборка", "pending");
// The design's rows (#1737 R2): the second probe's checks for R's stand-in `n`; row 6 brings R in
// the first probe, which defers before any effect (R3), and in row 8 both answers fail on Сборка.
const ROWS: Readonly<Record<string, (n: string) => unknown[]>> = {
  "1 R pending": (n) => [check(n, "pending")],
  "2 R failure": (n) => [check(n, "failure")],
  "3 S and R pending": (n) => [S, check(n, "pending")],
  "4 S pending, R failure": (n) => [S, check(n, "failure")],
  "5 R success": (n) => [check(n, "success")],
  "8 S failed, R pending": (n) => [check("Сборка", "failure"), check(n, "pending")],
};
/** The rows whose answers lead Python two ways, and the names the port's hold gives. */
const SPLIT: Readonly<Record<string, string>> = {
  "1 R pending": RARE_NAME,
  "2 R failure": RARE_NAME,
  "4 S pending, R failure": `Сборка, ${RARE_NAME}`,
};

type Case = { op: OnceOp; row: string; answer: Answer; queue: boolean; fresh: boolean };

/** `op` with its probes' checks, queued or merged, and a confirmed retry clearing an older marker
 * when `fresh`. */
function late(op: OnceOp, probes: unknown[][], queue: boolean, fresh: boolean, budget: string) {
  const read = probes.map((checks) => ({ return: { ...op.current, checks } }));
  const { enqueue: _enqueue, ...inputs } = op.inputs;
  const state = [op.current["head"], "main", "open", op.set["_linked_issues"]];
  const marker = {
    marker: [{ return: { state: "pending", retry_removed: "ev-0" } }],
    state: [{ return: state, confirm: ["ev-1"] }],
    status: [{ return: { status: "removed", reason: "flaky", removal_id: "ev-1" } }],
  };
  return {
    ...op,
    useQueue: queue,
    inputs: queue ? { ...inputs, enqueue: true } : inputs,
    env: {
      AO_WAIT_CHECKS_BASE_SECONDS: "0.25",
      AO_WAIT_CHECKS_MAX_SECONDS: "0.5",
      AO_WAIT_CHECKS_BUDGET_SECONDS: budget,
    },
    set: {
      ...op.set,
      wait_checks: true,
      _wait_checks_deadline: null,
      retry_removed: fresh ? "ev-1" : null,
    },
    script: { ...op.script, read, ...(fresh ? marker : {}) },
  };
}

function cases(): Case[] {
  const gen = generator(617_1737_2);
  return onceOperations(617_1737_2, 150).flatMap((op, index) => {
    const rows = Object.keys(ROWS).concat(index % 3 === 0 ? ["6 R first"] : []);
    return rows.flatMap((row) =>
      (["A", "B"] as const).flatMap((answer) =>
        [true, false].map((queue) => {
          const n = ANSWERS[answer];
          const fresh = gen.next() < 0.8;
          const third = gen.pick([[], [], [S], [check(n, "success")]]);
          const make = ROWS[row];
          const probes =
            make === undefined ? [[check(n, "pending")], third] : [[S], make(n), third];
          const budget = gen.pick(["0.4", "1.25", "6.25"]);
          return { op: late(op, probes, queue, fresh, budget), row, answer, queue, fresh };
        }),
      ),
    );
  });
}

type Declared = Extract<Compared, { declared: string }>;

/** A declared hold: only A's queue, where its answers part, with the marker gone as Python left it
 * and nothing written in the attempt that held. R in the first probe holds only past a wait for the
 * lock, under the deadline. */
function held(got: Declared, { row, answer, queue, fresh }: Case, label: string) {
  const first = got.fakes.findIndex((call) => call[0] === "forge" || call[0] === "state");
  assert.ok(first >= 0, `${label}: no forge or state call`);
  const waited = got.fakes.slice(0, first).some((call) => call[0] === "sleep");
  const names = row === "6 R first" && waited ? RARE_NAME : SPLIT[row];
  assert.ok(answer === "A" && queue && names !== undefined, label);
  assert.equal(got.declared, UNSTABLE, label);
  assert.ok(got.text.endsWith(`(pending: ${names})`), `${label}: ${got.text}`);
  if (fresh)
    assert.ok(
      got.fakes.some((call) => call[0] === "unlink"),
      label,
    );
  const attempt = got.fakes.slice(got.fakes.findLastIndex((call) => call[0] === "sleep") + 1);
  assert.ok(!attempt.some((call) => call[0] === "write"), label);
}

/** Each adapter holds on every split row and goes on past the first probe on the others. */
function covered(seen: ReadonlyMap<string, number>, stats: string) {
  for (const adapter of ["github", "executable"]) {
    for (const row of Object.keys(SPLIT)) {
      assert.ok(
        (seen.get(`${adapter} queue ${row} held`) ?? 0) >= 5,
        `${adapter} ${row}: ${stats}`,
      );
      const other = `${adapter} queue ${row} B past the first probe`;
      assert.ok((seen.get(other) ?? 0) >= 5, `${other}: ${stats}`);
    }
    for (const row of ["3 S and R pending", "5 R success", "8 S failed, R pending"])
      for (const answer of ["A", "B"]) {
        const key = `${adapter} queue ${row} ${answer} past the first probe`;
        assert.ok((seen.get(key) ?? 0) >= 5, `${key}: ${stats}`);
      }
    for (const row of Object.keys(ROWS))
      for (const answer of ["A", "B"])
        assert.ok(
          [...seen.keys()].some((key) => key.startsWith(`${adapter} merge ${row} ${answer}`)),
          `${adapter} merge ${row} ${answer}: ${stats}`,
        );
  }
}

void test("a later probe's name Python's Unicode decides holds past the effect only where Python's answers part (#1737 R2)", (t) => {
  const all = cases();
  const expected = python(
    all.map(({ op }) => op),
    ONCE_CALLS,
  );
  const seen = new Map<string, number>();
  const count = (key: string) => seen.set(key, (seen.get(key) ?? 0) + 1);
  let deferred = 0;
  for (const [index, c] of all.entries()) {
    const [result] = expected[index] ?? [[]];
    const theirs = (result[1] as unknown[])[5] as unknown[][];
    const slept = theirs.some((call) => call[0] === "sleep");
    const where = `${github(c.op) ? "github" : "executable"} ${c.queue ? "queue" : "merge"}`;
    const label = `op ${index}: ${c.row} ${c.answer} ${where}`;
    const got = compare(c.op, index, expected[index]);
    if ("declared" in got) {
      held(got, c, label);
      count(`${where} ${c.row} held`);
    } else if ("deferred" in got) {
      deferred += 1;
      // R in the first probe defers before any effect (compare checks it made none).
      if (got.deferred === UNSTABLE) assert.ok(c.row === "6 R first" && c.answer === "A", label);
    } else count(`${where} ${c.row} ${c.answer}${slept ? " past the first probe" : ""}`);
  }
  const stats = JSON.stringify([...seen].sort(([x], [y]) => (x < y ? -1 : 1)));
  covered(seen, stats);
  assert.ok(all.length >= 3000, `ops ${all.length}`);
  assert.ok(deferred < all.length * 0.05, `deferred ${deferred}`);
  t.diagnostic(`compared ${all.length}, deferred ${deferred}; ${stats}`);
});
