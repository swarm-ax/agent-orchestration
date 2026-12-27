import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";

import { ref, setup } from "./full-range-fixture.process.test.ts";

export type Row = Record<string, unknown>;

/** Drop the clock and the random key; every other field of an appended event must match. */
function stable(text: string): Row[] {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const { ts: _ts, idempotency_key: _key, ...event } = JSON.parse(line) as Row;
      return event;
    });
}

export function capFixture(t: TestContext, options: Row = {}): ReturnType<typeof fixture> {
  return fixture(t, options);
}
function fixture(t: TestContext, options: Row) {
  const fx = setup(
    t,
    "- Review-options: " + JSON.stringify({ chain_automatic_merges: false, ...options }) + "\n",
  );
  const cap = (extra: Row = {}): Row => ({
    event: "review-cap",
    repo: "demo",
    ref,
    base: fx.base,
    head: fx.head,
    decision: "final-review",
    ts: "2026-12-25T11:00:00Z",
    ...extra,
  });
  const rounds = (count: number, extra: Row = {}): Row[] =>
    Array.from({ length: count }, (_, i) => ({
      ...fx.first,
      implementer: "alpha",
      run_id: "run" + String(i + 1),
      ...extra,
    }));
  /** Both engines read the same ledger. A defer writes nothing and names its reason. */
  function compare(rows: Row[], base = fx.base) {
    const { actual, py, saved, expected, written, oracle } = fx.run(rows, base);
    const detail = JSON.stringify({ rows, actual, py }, null, 1);
    if (actual.status === "defer") {
      assert.equal(saved, null, detail);
      assert.equal(written, "", detail);
      return { reason: actual.reason, py };
    }
    assert.deepEqual(actual, { status: "handled", ...py }, detail);
    assert.deepEqual(saved, expected, detail);
    assert.deepEqual(stable(written), stable(oracle), detail);
    return { reason: null, py };
  }
  function parity(rows: Row[], code: number, pattern = "", base = fx.base): string {
    const { reason, py } = compare(rows, base);
    assert.equal(reason, null, py.stdout);
    assert.equal(py.exitCode, code, py.stdout + py.stderr);
    assert.ok(py.stdout.includes(pattern), py.stdout);
    return py.stdout;
  }
  function deferred(rows: Row[], reason: string, base = fx.base): void {
    assert.equal(compare(rows, base).reason, reason);
  }
  /** Like `deferred` without the Python run, for tables whose rows differ only in the event. */
  function defers(rows: Row[], reason: string): void {
    const { actual } = fx.native(rows);
    assert.deepEqual(actual, { status: "defer", reason }, JSON.stringify(rows[0]));
  }
  return { ...fx, cap, rounds, compare, parity, deferred, defers };
}

/** A checkout whose name looks generated selects Python's unrecorded hold. */
export function moveCheckout(fx: ReturnType<typeof setup>, name: string): void {
  const next = join(dirname(fx.repo), name);
  fx.git("worktree", "add", "--detach", "-q", next);
  fx.args[fx.args.indexOf(fx.repo)] = next;
}
