// B7 rows for the effect guard, `orch_identity_admission.validate_effect`: the drift check it keeps
// from Python's retired identity layer, the assets it reads again before the effect, B6f2's
// linked-issue comparison the guard relies on, and, at one-call landing's attempt, that a live
// range that moved, closed, went draft, changed its linked issues or failed to read, or assets
// landing reads that changed or cannot be read, never reach the effect. finish.test.ts and
// queue-receipt.test.ts hold the live-range rows for their sites.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { LandArgs } from "../command.ts";
import { world } from "./base-world-harness.process.test.ts";
import {
  effectGuard,
  IDENTITY_CHANGED,
  PyOSError,
  PyValueError,
  verifyLiveRange,
} from "./entry.ts";
import type { DecidedAssets, PyJson, PyObject } from "./entry.ts";
import { A, B, dict, execute, H, N, PASSED, RANGE } from "./once-fakes.test.ts";
import type { Event, Run } from "./once-fakes.test.ts";

const live = (fields: Record<string, PyJson> = {}): PyObject => dict({ ...RANGE, ...fields });

/** The assets text land-check decided from, read again (unchanged by default) before the effect. */
const decided = (text: string, again: string | Error = text): DecidedAssets => ({
  decided: text,
  read: () => {
    if (again instanceof Error) throw again;
    return again;
  },
});
const SAME = decided("{}");

/** Whether the guard built from `a` holds `range` with Python's message. */
function holds(a: LandArgs, range: PyObject | null, assets = SAME): boolean {
  try {
    effectGuard(a, assets)(range);
    return false;
  } catch (error) {
    if (error instanceof PyValueError && error.message === IDENTITY_CHANGED) return true;
    throw error;
  }
}

void test("B7: the guard holds a --head the live range does not carry, where Python's admission runs", () => {
  // `request.supplied_head and live.get("head") != request.supplied_head`.
  assert.equal(holds(A, live()), false);
  assert.equal(holds(A, live({ head: N })), true);
  assert.equal(holds({ ...A, head: H.toUpperCase() }, live()), true);
  const bare = new Map([...live()].filter(([name]) => name !== "head"));
  assert.equal(holds(A, bare), true);
  assert.equal(holds(A, live({ head: 7 })), true);
  // No --head, an empty one or one that is not text: nothing to compare.
  for (const head of [undefined, null, "", 7])
    assert.equal(holds({ ...A, head }, live({ head: N })), false);
  // `validate_effect(core)` without `live`, before the receipt write, compares nothing.
  assert.equal(holds(A, null), false);
  // `Change.raw` is the target, else the ref: without either, Python returns before its layer.
  assert.equal(holds({ ...A, target: null, ref: null }, live({ head: N })), false);
  assert.equal(holds({ ...A, target: "", ref: "" }, live({ head: N })), false);
  assert.equal(holds({ ...A, target: null }, live({ head: N })), true);
  assert.equal(holds({ ...A, ref: null }, live({ head: N })), true);
  // The guard keeps the namespace it was built from, as `Change` keeps the parsed one.
  const a: Record<string, unknown> = { ...A };
  const guard = effectGuard(a, SAME);
  a["head"] = N;
  a["target"] = null;
  assert.doesNotThrow(() => guard(live()));
  assert.throws(() => guard(live({ head: N })), PyValueError);
});

void test("B7: B6f2 compares linked issues as a canonical set, so only the same set passes", () => {
  const git = world({ local: [B, H], reads: {}, fetches: {} });
  const ports = { exec: git.exec, env: { PATH: "/usr/bin" }, clock: git.clock, gitDeadline: null };
  const check = { reviewedBase: B, useQueue: false };
  const verified = (issues: PyJson): boolean => {
    try {
      verifyLiveRange(ports, "repo", live(), live({ linked_issues: issues }), check);
      return true;
    } catch (error) {
      if (error instanceof PyValueError) return false;
      throw error;
    }
  };
  const [one, two, three] = ["github.com/o/r#1", "github.com/o/r#2", "github.com/o/r#3"];
  // The residual: a reorder, a duplicate or an entry that is not a ref passes, as the same set.
  for (const same of [
    [two, one],
    [one, one, two],
    [one, "", 7, two],
  ])
    assert.equal(verified(same), true, JSON.stringify(same));
  // A changed set still holds before the effect guard runs.
  for (const changed of [[one], [one, two, three], [one, three], [], null])
    assert.equal(verified(changed), false, JSON.stringify(changed));
  assert.deepEqual(git.calls, []);
});

/** A one-call merge, or queue, whose live read answers `read`, behind the real effect guard. */
function attempt(a: LandArgs, read: PyObject | Error, assets = SAME, useQueue = false): Run {
  return execute(
    a,
    { useQueue },
    {
      effect: (range: PyObject) => effectGuard(a, assets)(range),
      forge: (operation: string) => {
        if (operation === "status") return dict({ status: "not admitted" });
        if (operation !== "read") return dict(RANGE);
        if (read instanceof Error) throw read;
        return read;
      },
    },
  );
}

const effects = (run: Run) =>
  run.events.filter(
    (event) => event[0] === "forge" && event[1] !== "read" && event[1] !== "status",
  );

void test("B7: one-call landing never reaches its effect from a live range that drifted after admission", () => {
  const rows: [string, LandArgs, PyObject | Error][] = [
    ["moved head", A, live({ head: N })],
    ["closed", A, new PyValueError("the pull request is closed")],
    ["draft", A, live({ draft: true })],
    ["linked issue changed", A, live({ linked_issues: ["github.com/o/r#1", "github.com/o/r#3"] })],
    ["failed read", A, new PyValueError("forge adapter read failed")],
    ["unreadable", A, new PyOSError("forge adapter unreachable")],
    ["--head drift", { ...A, head: H.toUpperCase() }, live()],
  ];
  for (const [name, a, read] of rows) {
    const run = attempt(a, read);
    assert.notDeepEqual(run.got, PASSED, name);
    assert.deepEqual(effects(run), [], name);
    if (name === "--head drift") assert.ok(JSON.stringify(run.got).includes(IDENTITY_CHANGED));
  }
  // The same range merges once, a reordered set of the same linked issues too.
  for (const read of [live(), live({ linked_issues: ["github.com/o/r#2", "github.com/o/r#1"] })]) {
    const run = attempt(A, read);
    assert.deepEqual(run.got, PASSED);
    assert.deepEqual(effects(run), [["forge", "merge", H]]);
  }
});

// What land-check decided from: a high-risk merge through the queue, without the cross-family rule.
const DECIDED = `preferences:
  review:
    cross_family_high_risk: false
    signal: label
  landing:
    merge_queue: true
  context:
    refresh_percent: "80"
  ledger:
    path: /ledger
models:
  - name: m
followups: []
updated: 2026-12-23
`;
/** `DECIDED` with `line` set in place of `old`, or added after `preferences:`. */
const edited = (old: string | null, line: string): string =>
  old === null
    ? DECIDED.replace("preferences:\n", `preferences:\n${line}\n`)
    : DECIDED.replace(old, line);

void test("B7: assets landing reads that changed or cannot be read after the decision hold every effect, queued or merged", () => {
  const rows: [string, string | Error][] = [
    ["cross_family_high_risk turned on", edited("false", "true")],
    ["models", edited("  - name: m", "  - name: n")],
    ["context", edited('refresh_percent: "80"', "refresh_percent: 90")],
    ["ledger path", edited("path: /ledger", "path: /other")],
    ["merge queue off", edited("merge_queue: true", "merge_queue: false")],
    ["review rule added", edited("    signal: label", "    signal: label\n    max_rounds: 2")],
    ["worktrees", edited(null, "  worktrees:\n    retire: off")],
    ["hold hours", edited(null, "  land_hold_hours: 4")],
    ["prod remote", edited(null, "  prod_remote: upstream")],
    [
      "repo aliases",
      edited("    path: /ledger", "    path: /ledger\n    repo_aliases:\n      o/r: o/s"),
    ],
    [
      "harnesses",
      `${DECIDED}harnesses:\n  codex:\n    preferences:\n      review:\n        signal: comment\n`,
    ],
    ["preferences gone", "models: []\n"],
    ["truncated before review's signal", DECIDED.slice(0, DECIDED.indexOf("    signal: label"))],
    ["truncated to nothing", ""],
    ["unreadable", new PyOSError("Permission denied")],
    ["unparseable", new PyValueError("assets.yaml: expected a top-level mapping")],
    ["not a mapping", "- review\n"],
  ];
  for (const useQueue of [false, true])
    for (const [name, again] of rows) {
      const label = `${name}, ${useQueue ? "queue" : "merge"}`;
      const run = attempt(A, live(), decided(DECIDED, again), useQueue);
      assert.ok(JSON.stringify(run.got).includes(IDENTITY_CHANGED), label);
      assert.deepEqual(effects(run), [], label);
      assert.ok(!run.events.some((event) => event[0] === "write"), label);
      // The receipt write's guard, without a live range, holds the same assets.
      assert.equal(holds(A, null, decided(DECIDED, again)), true, label);
    }
});

void test("B7: unhashed metadata, a reorder or an empty harnesses key reach the effect", () => {
  const rows: [string, string][] = [
    ["same", DECIDED],
    ["followups", edited("followups: []", "followups:\n  - github.com/o/r#9")],
    ["updated", edited("updated: 2026-12-23", "updated: 2026-12-24")],
    [
      "reordered",
      edited(
        "    cross_family_high_risk: false\n    signal: label",
        "    signal: label\n    cross_family_high_risk: false",
      ),
    ],
    ["empty harnesses", `${DECIDED}harnesses:\n`],
  ];
  for (const useQueue of [false, true])
    for (const [name, again] of rows) {
      const label = `${name}, ${useQueue ? "queue" : "merge"}`;
      const run = attempt(A, live(), decided(DECIDED, again), useQueue);
      const mutation: Event = ["forge", useQueue ? "queue" : "merge", H];
      assert.deepEqual(effects(run)[0], mutation, label);
      // The guard, and the assets it reads, run after admission and the live read, and only the
      // attempt marker Python writes after `validate_effect` comes between it and the effect.
      const at = (match: (event: Event) => boolean) => run.events.findIndex(match);
      const guard = at((event) => event[0] === "effect");
      const read = at((event) => event[0] === "forge" && event[1] === "read");
      const effect = at((event) => event.join() === mutation.join());
      assert.ok(read !== -1 && read < guard && guard < effect, label);
      const between = run.events.slice(guard + 1, effect).map((event) => event[0]);
      assert.deepEqual([...new Set(between)], ["read", "write"], label);
    }
  // Without `--target` or `--ref` Python returns before its layer and reads nothing again.
  const bare = { ...A, target: null, ref: null };
  assert.equal(holds(bare, live(), decided(DECIDED, new PyOSError("Permission denied"))), false);
  assert.equal(holds(bare, null, decided(DECIDED, edited("false", "true"))), false);
});

// The engine reads `2` and `2.0`, or `0.0` and `-0.0`, alike, and `٤` as text; Python's loader
// reads an int, a float and an int, and `policy_revision` hashes each as it reads it.
const NUMBERED = DECIDED.replace("    signal: label", "    signal: label\n    max_rounds: 2");

void test("B7: a changed file whose landing values hold a number holds, as the engine cannot tell an int from a float", () => {
  const rows: [string, string, string, boolean][] = [
    ["the same text", NUMBERED, NUMBERED, false],
    [
      "an int rewritten as a float",
      NUMBERED,
      NUMBERED.replace("max_rounds: 2", "max_rounds: 2.0"),
      true,
    ],
    [
      "zero as minus zero",
      edited(null, "  land_hold_hours: 0.0"),
      edited(null, "  land_hold_hours: -0.0"),
      true,
    ],
    [
      "a digit quoted",
      edited(null, "  land_hold_hours: \u0664"),
      edited(null, '  land_hold_hours: "\u0664"'),
      true,
    ],
    // Stricter than Python, which hashes neither key: the engine cannot show the number is the same.
    [
      "only updated",
      NUMBERED,
      NUMBERED.replace("updated: 2026-12-23", "updated: 2026-12-24"),
      true,
    ],
    [
      "only updated, no number",
      DECIDED,
      edited("updated: 2026-12-23", "updated: 2026-12-24"),
      false,
    ],
  ];
  for (const [name, text, again, held] of rows)
    for (const range of [live(), null])
      assert.equal(holds(A, range, decided(text, again)), held, name);
});

void test("B7: the guard keeps the assets text it was built from, so a seam that reads it again holds", () => {
  // `decided` read from the file each time: Python keeps the policy it admitted, so a change after
  // the decision holds even though both reads now agree.
  let file = DECIDED;
  const assets: DecidedAssets = {
    get decided() {
      return file;
    },
    read: () => file,
  };
  const guard = effectGuard(A, assets);
  file = edited("merge_queue: true", "merge_queue: false");
  assert.throws(
    () => guard(null),
    (error) => error instanceof PyValueError && error.message === IDENTITY_CHANGED,
  );
});

/** `DECIDED` with a landing list holding `item`. */
const LISTED = (item: string): string =>
  edited("merge_queue: true", `merge_queue: true\n    rules:\n      - ${item}`);

void test("B7: a landing list compares its items, so a mapping or a number inside it holds", () => {
  // Python's `policy_revision` holds on both changes: it reads `2` as an int, `2.0` as a float.
  const rows: [string, string, string, boolean][] = [
    ["a mapping in a list changed", LISTED("name: a"), LISTED("name: b"), true],
    ["a number in a list rewritten as a float", LISTED("2"), LISTED("2.0"), true],
    // The control: the list parses, so only what changed decides.
    [
      "a mapping in a list, only updated changed",
      LISTED("name: a"),
      LISTED("name: a").replace("updated: 2026-12-23", "updated: 2026-12-24"),
      false,
    ],
  ];
  for (const [name, text, again, held] of rows)
    for (const range of [live(), null])
      assert.equal(holds(A, range, decided(text, again)), held, name);
});

void test("policy numbers outside landing preferences hold on int to float drift", () => {
  const before = "preferences:\n  context:\n    refresh_percent: 80\n";
  assert.equal(holds(A, live(), decided(before, before.replace("80", "80.0"))), true);
});
