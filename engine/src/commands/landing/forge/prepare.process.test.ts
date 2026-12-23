// F9.11-F9.15 with F9.1-F9.10: `preparedLanding` (the range read, then P10) against Python's real
// `_prepare_landing` over seeded reads, checkouts and receipts (prepare-harness.process.test.ts),
// from the namespace Python's range read starts with. The outcome, the recovery, the namespace
// fields P10 sets, every fake call, the commits the checkout ends with and, without Python's git
// cache, every git call must match.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../../review/report-text.ts";
import { given, oneCall } from "../command.ts";
import { forgeRef } from "../forge-item.ts";
import { LandingError } from "../stop.ts";
import { python, world } from "./base-world-harness.process.test.ts";
import type { Call } from "./base-world-harness.process.test.ts";
import { preparedLanding, pyJsonLoads } from "./entry.ts";
import type { PreparePorts } from "./entry.ts";
import { PREPARE_CALLS, prepareOperations } from "./prepare-harness.process.test.ts";
import type { PrepareOp } from "./prepare-harness.process.test.ts";
import { pyKind, rangeFakes } from "./range-read-harness.process.test.ts";

const KEYS = [
  "_observed_range",
  "_auto_fetched_commits",
  "_queue_base_invariant",
  "_landing_recovery",
  "_landing_retry_command",
  "base",
  "head",
  "_linked_issues",
];
const plain = (value: unknown): unknown =>
  value instanceof Map
    ? Object.fromEntries([...value].map(([key, item]) => [key, plain(item)]))
    : Array.isArray(value)
      ? value.map(plain)
      : value;
const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null)) as unknown;
const unset = (value: unknown): unknown => (value === undefined ? "unset" : json(plain(value)));
// Python's ValueError and its subclasses become the landing's error.
const VALUE_ERRORS = new Set(["ValueError", "LandingRetry", "QueueOutcomeUnknown"]);

type Python = [
  Record<string, unknown> | null,
  boolean,
  unknown[],
  Record<string, unknown>,
  unknown[],
];

type Row =
  | {
      readonly deferred: string;
      readonly calls: Call[];
      readonly fakes: unknown[];
      readonly local: string[];
    }
  | { readonly got: unknown[]; readonly calls: Call[]; readonly local: string[] };

/** `[outcome, recovery or P10's fields, fake calls]`, the git calls and commits, or a defer. */
function typescript(op: PrepareOp, entry: Record<string, unknown>, once: boolean): Row {
  const model = world(op.world);
  const fakes = rangeFakes(op.range);
  const git: PreparePorts = {
    exec: model.exec,
    env: { PATH: "/usr/bin" },
    clock: model.clock,
    gitDeadline: null,
    observePreflight: (_a, item, current, base, saved) =>
      fakes.calls.push([
        "observe",
        "repo",
        forgeRef(item),
        current.get("head") ?? null,
        base,
        saved !== null,
      ]),
  };
  const a: Record<string, unknown> = { ...entry };
  // The one-call flow keeps the approved range as the core's dict.
  if ("_approved_range" in entry)
    a["_approved_range"] = pyJsonLoads(JSON.stringify(entry["_approved_range"]));
  assert.equal(oneCall(a), once);
  const saved = given(a, "receipt") ? (op.saved as Parameters<typeof preparedLanding>[3]) : null;
  const local = () => [...model.local].sort();
  let outcome: unknown[];
  let fields: unknown;
  try {
    const done = preparedLanding({ range: fakes.ports, git, repoDir: "repo" }, a, once, saved);
    outcome = ["ok", forgeRef(done.prepared.item)];
    fields = Object.fromEntries(KEYS.map((key) => [key, unset(done.a[key])]));
  } catch (error) {
    if (error instanceof Defer)
      return {
        deferred: error.message,
        calls: json(model.calls) as Call[],
        fakes: json(fakes.calls) as unknown[],
        local: local(),
      };
    if (error instanceof LandingError) {
      outcome = ["raise", "ValueError", error.message];
      fields = error.recovery ?? "unset";
    } else
      outcome = ["raise", pyKind(error), error instanceof Error ? error.message : String(error)];
  }
  return {
    got: json([outcome, fields, fakes.calls]) as unknown[],
    calls: json(model.calls) as Call[],
    local: local(),
  };
}

/** The label a row counts toward: the outcome, or the start of the error's text. */
function label(outcome: unknown[]): string {
  if (outcome[0] === "ok") return "ok";
  const text = String(outcome[2]);
  const cuts = [";", " since", " is "].map((cut) => text.indexOf(cut)).filter((at) => at >= 0);
  return `${String(outcome[1])}: ${text.slice(0, Math.min(text.length, ...cuts))}`;
}

const LABELS = [
  "ok",
  "ValueError: forge range changed",
  "ValueError: fetch both forge commits and ensure they have a unique merge base",
  "ValueError: live review range",
  "ValueError: receipt linked_issues do not match live forge state",
  "ValueError: receipt does not match the forge range or item",
  "ValueError: receipt lacks a valid policy_blob_oid anchor",
  "ValueError: pass a canonical --target HOST/REPO-PATH#ITEM",
];

void test("4,500 seeded landing preparations match Python's _prepare_landing (F9.1-F9.15)", (t) => {
  const ops = prepareOperations(617_69, 4500);
  const expected = python(ops, PREPARE_CALLS);
  const seen = new Map<string, number>();
  const why = new Map<string, number>();
  let [compared, deferred, fetched] = [0, 0, 0];
  for (const [index, op] of ops.entries()) {
    const [result, calls, local] = expected[index] ?? [[], [], []];
    const [entry, once, outcome, after, fakeCalls] = result[1] as Python;
    // Python stopped before the range read, in what the core checks first.
    if (entry === null) continue;
    compared += 1;
    const where = `op ${index}: ${JSON.stringify(op)}`;
    const got = typescript(op, entry, once);
    if ("deferred" in got) {
      // The port deferred before any fetch, after a prefix of Python's calls.
      assert.deepEqual(got.calls, (op.cache ? got.calls : calls).slice(0, got.calls.length), where);
      assert.deepEqual(got.fakes, fakeCalls.slice(0, got.fakes.length), where);
      assert.deepEqual(got.local, [...op.world.local].sort(), where);
      deferred += 1;
      why.set(got.deferred, (why.get(got.deferred) ?? 0) + 1);
      continue;
    }
    const valueError = outcome[0] === "raise" && VALUE_ERRORS.has(String(outcome[1]));
    const theirs = valueError ? ["raise", "ValueError", outcome[2]] : outcome;
    // A recovery Python left as None is none, as the landing reads it.
    const recovery = after["_landing_recovery"];
    const shown = typeof recovery === "string" ? recovery : "unset";
    const fields = outcome[0] === "ok" ? after : valueError ? shown : undefined;
    assert.deepEqual(got.got, json([theirs, fields, fakeCalls]), where);
    assert.deepEqual(got.local, local, where);
    if (!op.cache) assert.deepEqual(got.calls, calls, where);
    if (local.length > op.world.local.length) fetched += 1;
    const key = label(theirs);
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const stats = JSON.stringify([...seen].sort(([x], [y]) => (x < y ? -1 : 1)));
  assert.deepEqual(
    LABELS.filter((key) => !seen.has(key)),
    [],
    stats,
  );
  assert.ok(compared >= 3000, `compared ${compared}`);
  assert.ok(fetched >= 100, `fetched ${fetched}`);
  assert.ok(deferred < compared * 0.05, `deferred ${deferred}: ${JSON.stringify([...why])}`);
  t.diagnostic(
    `compared ${compared}, deferred ${deferred} ${JSON.stringify([...why])}, fetched ${fetched}; ${stats}`,
  );
});
