// F9: `readLandingRange` against Python's `_read_landing_range` over seeded one-call and receipt
// reads (range-read-harness.process.test.ts): the outcome, the namespace's linked issues and
// recovery, and every collaborator call must match.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import { oneCall } from "../command.ts";
import { forgeRef } from "../forge-item.ts";
import { pyDumps, readLandingRange } from "./entry.ts";
import { operations, pyKind, python, rangeFakes } from "./range-read-harness.process.test.ts";
import type { RangeOp } from "./range-read-harness.process.test.ts";

const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null)) as unknown;

const unset = (value: unknown): unknown => (value === undefined ? "unset" : json(value));

/** One read on the port: `[outcome, [linked issues, recovery], calls]`, or what a defer left: its
 * calls, and the namespace before and after. */
function typescript(op: RangeOp, plain: Record<string, unknown>, once: boolean) {
  const a: Record<string, unknown> = { ...plain };
  assert.equal(oneCall(a), once, JSON.stringify(op));
  const run = rangeFakes(op);
  const before = json(a);
  let outcome: unknown[];
  try {
    const { item, current } = readLandingRange(run.ports, a, "co", once);
    outcome = ["ok", forgeRef(item), pyDumps(current)];
  } catch (error) {
    if (error instanceof Defer)
      return { deferred: json(run.calls) as unknown[], before, after: json(a) };
    outcome = ["raise", pyKind(error), error instanceof Error ? error.message : String(error)];
  }
  return json([
    outcome,
    [unset(a["_linked_issues"]), unset(a["_landing_recovery"])],
    run.calls,
  ]) as unknown[];
}

const MESSAGES = [
  "pass a canonical --target HOST/REPO-PATH#ITEM",
  "choose a checkout remote whose effective fetch URL matches the canonical forge repository",
  "PR head or target changed while reading the live range",
  "use a canonical target HOST/REPO-PATH#ITEM in the forge repository",
  "use the PR ref or a forge-confirmed linked issue with --ref",
  "use the same canonical forge item for --ref and --target",
];

void test("4,000 seeded one-call and receipt range reads match Python (F9.1-F9.10)", (t) => {
  const ops = operations(617_65, 4000);
  // Python's json.dumps output: plain JSON, read as plain objects.
  const expected = JSON.parse(python(ops)) as unknown[][];
  const seen = new Map<string, number>();
  let [parsed, deferred] = [0, 0];
  for (const [index, op] of ops.entries()) {
    const want = expected[index] ?? [];
    if (want.length === 1) continue;
    parsed += 1;
    const [plain, once, outcome, after, calls] = want as [
      Record<string, unknown>,
      boolean,
      unknown[],
      unknown,
      unknown,
    ];
    const got = typescript(op, plain, once);
    if (!Array.isArray(got)) {
      // A defer prints nothing and writes nothing (the read has no output and no writes), leaves
      // the namespace Python then reads as it was, and made only the first reads Python makes, so
      // Python's run repeats them, no other.
      const left = `op ${index} deferred after calls Python does not make: ${JSON.stringify(op)}`;
      assert.deepEqual(got.deferred, (calls as unknown[]).slice(0, got.deferred.length), left);
      assert.deepEqual(got.after, got.before, `op ${index} deferred after a namespace write`);
      deferred += 1;
      continue;
    }
    assert.deepEqual(got, [outcome, after, calls], `op ${index}: ${JSON.stringify(op)}`);
    const text = typeof outcome[2] === "string" ? outcome[2] : "";
    const message = outcome[0] === "ok" ? "ok" : (MESSAGES.find((m) => text === m) ?? "other");
    const key = `${once ? "once" : "receipt"} ${String(outcome[0])} ${String(outcome[1])} ${message}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  assert.ok(parsed >= 3000, `parsed ${parsed}`);
  assert.ok(deferred < parsed * 0.05, `deferred ${deferred}`);
  const keys = [...seen.keys()];
  for (const message of ["ok", ...MESSAGES])
    assert.ok(
      keys.some((key) => key.endsWith(` ${message}`)),
      `no op reached ${message}: ${JSON.stringify([...seen])}`,
    );
  t.diagnostic(
    `deferred ${deferred} of ${parsed}; ${JSON.stringify([...seen].sort(([x], [y]) => (x < y ? -1 : 1)))}`,
  );
});
