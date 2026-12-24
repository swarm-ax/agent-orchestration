// G3 against Python, one-call (points 1 and 2 of #617 G3). Python's side of a Defer is an
// interruption no handler of `_execute_one_call` catches, so Python stops where the port's Defer
// came from with what it wrote so far; its next run reads the marker left there.
// - Point 1: the queue or merge call defers past the pending marker. The port's calls are Python's
//   up to the interruption, byte for byte (the marker is the last write and nothing follows the
//   call), and its hold is the one Python's next run gives on that marker.
// - Point 2: the status check after an unknown outcome defers. The port's row is Python's with that
//   check raising a ValueError: the outcome stays unknown on the forge's detail.
// - Declared: a Defer once the admitted marker is written holds where Python's next run settles,
//   and Python's status check adds its error when `_landing_recovery` is set.
// queue-receipt.process.test.ts and finish.process.test.ts have points 3 to 5.
import assert from "node:assert/strict";
import { test } from "node:test";

import { python } from "./base-world-harness.process.test.ts";
import { compare, github, typescript } from "./once-compare-harness.process.test.ts";
import { ONCE_CALLS, onceOperations } from "./once-harness.process.test.ts";
import type { OnceOp, Step } from "./once-harness.process.test.ts";

const REASON = "a reason only Python decides";
const STATUS = "status down";
// `orch_landing_once.attempt_once` (orch_landing_once.py:241-242) on a pending marker.
const UNFINISHED =
  "queue outcome unknown: a previous attempt for this head did not finish; verify queue status before retrying";
// once_call's second StringIO is the one it prints to; an interruption leaves it unread.
const INTERRUPTED = String.raw`
class Interrupt(BaseException):
    pass

ERRORS["Interrupt"] = Interrupt
STRING_IO = io.StringIO

def interrupted(op, item):
    made = []
    def string_io(*args):
        made.append(STRING_IO(*args))
        return made[-1]
    io.StringIO = string_io
    try:
        return once_call(op, item)
    except Interrupt:
        return ["interrupted", ONCE["calls"], made[1].getvalue().splitlines() if len(made) > 1 else []]
    finally:
        io.StringIO = STRING_IO

EXTRA.update(once=interrupted)
`;

type Fake = unknown[];
type Full = [Record<string, unknown>, unknown[], unknown[][], boolean, unknown[], Fake[], string[]];
type Result = { readonly full: Full } | { readonly calls: Fake[]; readonly printed: string[] };

/** Python's rows for `ops`, as once-compare-harness reads them, and what each one ended with. */
function run(ops: readonly OnceOp[]) {
  const raw = python(ops, ONCE_CALLS + INTERRUPTED);
  const rows = raw.map(([result], index): Result => {
    assert.equal(result[0], "ok", `op ${index}: ${JSON.stringify(result)}`);
    const row = result[1] as unknown[];
    return row[0] === "interrupted"
      ? { calls: row[1] as Fake[], printed: row[2] as string[] }
      : { full: row as Full };
  });
  return { raw, rows };
}

const mutation = (call: Fake): boolean =>
  call[0] === "forge" && (call[1] === "queue" || call[1] === "merge");
const effect = (call: Fake): boolean =>
  ["write", "unlink", "sleep", "advice"].includes(String(call[0]));
/** An effect but for a lock wait's sleeps before the first read, as once-compare-harness counts. */
const effected = (calls: Fake[]): boolean => {
  const first = calls.findIndex((call) => call[0] === "forge" || call[0] === "state");
  return calls.some((call, index) => effect(call) && (call[0] !== "sleep" || index > first));
};
const marker = (call: Fake): boolean =>
  call[0] === "write" && String(call[1]).includes("/land-attempt.");
const statusCall = (op: OnceOp) => (call: Fake) =>
  github(op) ? call[0] === "state" : call[0] === "forge" && call[1] === "status";

/** `op` with one answer for every queue or merge call, no failing write, and `script`. */
function variant(op: OnceOp, answer: Step, script: Partial<OnceOp["script"]> = {}): OnceOp {
  const [first] = op.script.mutate ?? [];
  const kept = {
    ...(first?.verify ? { verify: first.verify } : {}),
    ...(first?.early ? { early: true as const } : {}),
  };
  return {
    ...op,
    script: { ...op.script, mutate: [{ ...kept, ...answer }], write: [{}], ...script },
  };
}

/** The steps a fake gives its first `count` calls, then `last`. */
function after(steps: readonly Step[] | undefined, count: number, last: Step): Step[] {
  const list = steps ?? [];
  return [
    ...Array.from({ length: count }, (_, at) => list[Math.min(at, list.length - 1)] ?? {}),
    last,
  ];
}

type Held = { readonly op: OnceOp; readonly text: string; readonly what: string };
type Case = { py: OnceOp; ts: OnceOp; entry: Record<string, unknown>; point: string };
/** A row's label key, whether the port deferred, and the hold Python's next run must give. */
type Judged = { readonly key: string; readonly deferred?: true; readonly held?: Held };

/** Python's interruption at the mutation, at the status check (its ValueError for the port's
 * Defer), and at the write after the admitted marker, over `base`. */
function cases(base: readonly OnceOp[]): Case[] {
  const ok = base.map((op) => variant(op, { return: null }));
  const lost = base.map((op) =>
    variant(op, { raise: ["QueueOutcomeUnknown", "enqueue timed out"] }),
  );
  const first = run([...ok, ...lost]).rows;
  const full = (index: number): Full =>
    "full" in (first[index] ?? {}) ? (first[index] as { full: Full }).full : assert.fail("cut");
  return base.flatMap((op, index) => {
    const entry = full(index)[0];
    const cut = variant(op, { raise: ["Interrupt", REASON] });
    const rows: Case[] = [{ py: cut, ts: cut, entry, point: "mutation" }];
    const theirs = full(base.length + index)[5];
    const at = theirs.findIndex(mutation);
    const name = github(op) ? "state" : "status";
    const before = theirs.slice(0, at).filter(statusCall(op)).length;
    const lostOp = lost[index] as OnceOp;
    const failing = (fail: Step): OnceOp => ({
      ...lostOp,
      script: { ...lostOp.script, [name]: after(op.script[name], before, fail) },
    });
    if (at >= 0 && theirs.slice(at + 1).some(statusCall(op))) {
      const [py, ts] = [
        failing({ raise: ["ValueError", STATUS] }),
        failing({ raise: ["Interrupt", STATUS] }),
      ];
      rows.push({ py, ts, entry, point: "status" });
    }
    const done = full(index)[5];
    const writes = done.filter((call) => call[0] === "write");
    const last = writes.at(-1);
    if (done.some(mutation) && last !== undefined && !marker(last)) {
      const write = after([{}], writes.length - 1, { raise: ["Interrupt", REASON] });
      const admitted = variant(op, { return: null }, { write });
      rows.push({ py: admitted, ts: admitted, entry, point: "admitted" });
    }
    return rows;
  });
}

/** Python's status check raised: the port's row is Python's but for what Python's check adds. */
function statusRow(
  ts: OnceOp,
  got: { got: unknown; declared: string[] },
  full: Full,
  label: string,
) {
  const [, outcome, gate, dropped, writes, calls, printed] = full;
  assert.deepEqual(got.declared, [STATUS], label);
  const text = String(gate[0]?.[2]);
  const check = `; status check: ${STATUS}`;
  const declared = text.endsWith(check);
  if (declared) {
    // Declared: Python adds the check's error once `_landing_recovery` is set, and its handler for
    // an adapter's status (orch_landing_once.py:107-109) sets it to the receipt preflight first.
    // The port keeps the forge's detail and the recovery it had.
    gate[0] = [gate[0]?.[0], gate[0]?.[1], text.slice(0, -check.length), gate[0]?.[3]];
    if (!github(ts)) writes[0] = ((got.got as unknown[])[3] as unknown[])[0];
  }
  assert.ok(String(gate[0]?.[2]).includes("; queue outcome unknown"), label);
  // The marker stays: nothing is removed once the call ran.
  const at = calls.findIndex(mutation);
  assert.ok(at >= 0 && !calls.slice(at).some((call) => call[0] === "unlink"), label);
  const row = [outcome, gate, dropped, writes, calls, printed];
  assert.deepEqual(got.got, JSON.parse(JSON.stringify(row)), label);
  return declared ? "status: declared" : "status: matched";
}

/** Python stopped at its interruption: the port's calls up to there, byte for byte, then its hold. */
function interrupted(
  c: Case,
  got: { got: unknown; declared: string[] },
  theirs: { calls: Fake[]; printed: string[] },
  label: string,
): Judged {
  const where = `${github(c.ts) ? "github" : "executable"} ${c.ts.useQueue ? "queue" : "merge"}`;
  const [ended, gate, , , calls, lines] = got.got as [
    unknown,
    unknown[][],
    unknown,
    unknown,
    Fake[],
    string[],
  ];
  if (got.declared.join() !== REASON) {
    // The port's own hold before Python's interruption (#1737 R2): its calls are Python's start.
    assert.deepEqual([ended, gate[0]?.[1]], [["rc", 3], "checks-pending"], label);
    assert.deepEqual(calls, theirs.calls.slice(0, calls.length), label);
    assert.ok(!calls.some(mutation), label);
    return { key: "the port's own Defer or hold" };
  }
  // Every call and write Python made before its interruption, byte for byte, and none after.
  assert.deepEqual([calls, lines], [theirs.calls, theirs.printed], label);
  if (gate[0]?.[1] === "checks-pending") {
    // G2: an earlier effect, but no marker in this attempt.
    const attempt = calls.slice(calls.findLastIndex((call) => call[0] === "sleep") + 1);
    assert.ok(!attempt.some(marker), label);
    return { key: `${where} before the marker` };
  }
  assert.deepEqual(
    [ended, gate[0]?.[1], gate[0]?.[2]],
    [["rc", 3], "receipt-or-forge", `hold landing; ${UNFINISHED}`],
    label,
  );
  const stop = Math.max(calls.findIndex(mutation), calls.findLastIndex(marker));
  const rest = calls.slice(stop + 1);
  assert.ok(
    stop >= 0 && rest.every((call) => c.point === "admitted" && call[0] === "write"),
    label,
  );
  const text = String(calls.filter(marker).at(-1)?.[2]);
  return {
    key: `${where} ${c.point}: held`,
    held: { op: c.py, text, what: `${where} ${c.point}` },
  };
}

/** One case against Python's row for it. */
function judge(c: Case, index: number, second: ReturnType<typeof run>): Judged {
  const label = `${c.point} op ${index}: ${JSON.stringify(c.ts)}`;
  const theirs = second.rows[index] as Result;
  const where = `${github(c.ts) ? "github" : "executable"} ${c.ts.useQueue ? "queue" : "merge"}`;
  if ("full" in theirs && c.point !== "status") {
    // Python went on: the one-call differential's rules, its row or the port's own holds.
    const compared = compare(c.ts, index, second.raw[index]);
    if ("keys" in compared) return { key: `${where} ${c.point}: not reached` };
    return {
      key: "the port's own Defer or hold",
      ...("deferred" in compared ? { deferred: true } : {}),
    };
  }
  const got = typescript(c.ts, c.entry);
  if ("deferred" in got) {
    // Before any effect the Defer stays, the call's or the port's own earlier one: the calls are
    // the start of Python's, and the namespace is as it was.
    assert.deepEqual([got.lines, got.a, effected(got.fakes)], [[], got.start, false], label);
    const calls = "full" in theirs ? theirs.full[5] : theirs.calls;
    const own = got.deferred !== REASON;
    assert.deepEqual(got.fakes, own ? calls.slice(0, got.fakes.length) : calls, label);
    return { key: own ? "the port's own Defer or hold" : `${where} deferred`, deferred: true };
  }
  if ("full" in theirs) return { key: `${where} ${statusRow(c.ts, got, theirs.full, label)}` };
  return interrupted(c, got, theirs, label);
}

/** Python's next run on the marker each hold left: the same hold, or for an admitted marker
 * (declared) the settled outcome. */
function nextRuns(held: readonly Held[]): string[] {
  const reruns = held.map(({ op, text }) => ({
    ...op,
    script: { ...op.script, marker: [{ return: JSON.parse(text) as unknown }] },
  }));
  return run(reruns).rows.map((next, index) => {
    const { what, text } = held[index] as Held;
    const label = `rerun ${index} ${what}: ${JSON.stringify(reruns[index])}`;
    assert.ok("full" in next, label);
    const [, outcome, gate] = next.full;
    if (what.endsWith("admitted")) {
      // Declared: Python's next run settles on the admitted marker the port's hold calls unknown.
      assert.ok(text.includes('"state": "admitted"'), label);
      const settled = reruns[index]?.useQueue === true ? "queued" : "merged";
      assert.deepEqual(outcome, ["settled", settled], label);
      return `${what}: declared`;
    }
    assert.ok(text.includes('"state": "pending"'), label);
    const hold = [gate.at(-1)?.[1], gate.at(-1)?.[2]];
    assert.deepEqual(
      [outcome, ...hold],
      [["rc", 3], "receipt-or-forge", `hold landing; ${UNFINISHED}`],
      label,
    );
    return `${what}: next run`;
  });
}

void test("G3: a Defer past one-call's pending marker holds as Python's next run does; one in the status check keeps its detail", (t) => {
  const ops = cases(onceOperations(617_3, 2300));
  const second = run(ops.map(({ py }) => py));
  const judged = ops.map((c, index) => judge(c, index, second));
  const held = judged.flatMap(({ held: one }) => (one === undefined ? [] : [one]));
  const keys = [...judged.map(({ key }) => key), ...nextRuns(held)];
  const seen = new Map<string, number>();
  for (const key of keys) seen.set(key, (seen.get(key) ?? 0) + 1);
  const deferred = judged.filter((row) => row.deferred === true).length;
  const stats = JSON.stringify([...seen].sort(([x], [y]) => (x < y ? -1 : 1)));
  t.diagnostic(`compared ${ops.length}, deferred ${deferred}; ${stats}`);
  for (const adapter of ["github", "executable"])
    for (const key of [
      "queue mutation: next run",
      "merge mutation: next run",
      "queue status: declared",
      "queue admitted: declared",
      ...(adapter === "github" ? ["queue status: matched"] : []),
    ])
      assert.ok((seen.get(`${adapter} ${key}`) ?? 0) >= 5, `${adapter} ${key}: ${stats}`);
  assert.ok(ops.length >= 3000, `ops ${ops.length}`);
  assert.ok(deferred < ops.length * 0.05, `deferred ${deferred}`);
});
