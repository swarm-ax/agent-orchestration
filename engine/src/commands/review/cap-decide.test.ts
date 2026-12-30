// A4a of #617: `review-round --cap` (`decide`, orch_review_cap.py) and the `--close-and-redesign`
// inspection in TypeScript, case by case (C0-C7 of the plan), with hooks that answer from a state.
// Python's decide appends at most one row and prints after it, so every hook that defers, and a report
// that would raise after the row, leaves nothing written and nothing printed.
import assert from "node:assert/strict";
import { test } from "node:test";

import { PyOSError, PyValueError } from "../landing/forge/errors.ts";
import { capTurn, decide } from "./cap-decide.ts";
import type { CorrectionCycle, DecideHooks } from "./cap-decide.ts";
import { CORRECTION_DISABLED } from "./cap-flow.ts";
import type { Row } from "./projection.ts";
import { Defer } from "./report-text.ts";
import type { CapTurn } from "./review-round.ts";

const [A, B, C] = ["a", "b", "c"].map((char) => char.repeat(40)) as [string, string, string];
const NOW = "2026-12-23T10:00:00+00:00";
const OPTIONS: Row = {
  max_rounds: 3,
  on_cap: "final-review",
  post_cap_fix_review: "never",
  round_counting: "review",
};
const CAP = "orch.py review-round --cap --ref v1 --repo-name o/r --repo-dir /repo";
const round = (id: string, extra: Row = {}): Row => ({
  event: "review-round",
  repo: "o/r",
  ref: "v1",
  run_id: id,
  result: "findings",
  charge_v1: 1,
  base: A,
  head: B,
  ...extra,
});
const CAPPED = [round("r1"), round("r2"), round("r3")];
const ONCE = {
  ...OPTIONS,
  post_cap_fix_review: "once",
  after_cap_blocking: ["regression-vs-base", "security", "data-loss"],
  after_cap_nonblocking: ["follow-up", "accepted-risk"],
};
/** A correction cycle's reserved slot for A..B. */
const SLOT: Row = {
  event: "review-cap",
  repo: "o/r",
  ref: "v1",
  decision: "final-review",
  cycle: "c1",
  cap_v1: 1,
  spend_run: "r3",
  candidate: "ORIGINAL",
  fix_origin: null,
  base: A,
  head: B,
};
const cycle = (slot: Row, extra: Partial<CorrectionCycle> = {}): CorrectionCycle => ({
  slot,
  final: {},
  changed: false,
  spend: round("r3"),
  facts: "facts",
  ...extra,
});

interface State {
  rounds?: readonly Row[];
  decision?: Row;
  final?: Row;
  policy?: Row | string;
  hold?: string;
  pin?: readonly [string, string] | string;
  redesign?: readonly Row[] | Error;
  cycle?: CorrectionCycle | Error;
  project?: string;
  implementer?: unknown;
}

/** A turn and hooks that answer from `state`, with what they were asked, wrote and printed. */
function run(a: Row, state: State = {}, throwing?: keyof DecideHooks) {
  const log = { calls: [] as string[], printed: [] as string[], appended: [] as Row[], commits: 0 };
  const turn: CapTurn = {
    a,
    root: "/repo",
    repo: "o/r",
    ref: "v1",
    path: "/ledger.jsonl",
    assets: { map: new Map(), text: "" },
    options: OPTIONS,
    now: NOW,
    out: {
      print: (line) => void log.printed.push(line),
      write: (change) => change(),
      commit: () => {
        log.commits++;
      },
    },
  };
  const asked = <T>(name: keyof DecideHooks, answer: () => T): T => {
    log.calls.push(name);
    if (name === throwing) throw new Defer(name);
    return answer();
  };
  const hooks: DecideHooks = {
    lock: (work) => asked("lock", work),
    refreshScope: () => asked("refreshScope", () => undefined),
    history: () =>
      asked("history", () => ({
        rounds: state.rounds ?? CAPPED,
        decision: state.decision ?? {},
        final: state.final ?? {},
        snapshots: [],
      })),
    correctionPolicy: (options) => asked("correctionPolicy", () => state.policy ?? options),
    observeDecision: () => asked("observeDecision", () => undefined),
    patchHold: () => asked("patchHold", () => state.hold),
    updatedRangeAction: (_ref, _final, base, head, only) =>
      asked(
        "updatedRangeAction",
        () => `${only ? "select" : "review"} ${String(base)}..${String(head)}`,
      ),
    replayCycle: () =>
      asked("replayCycle", () => {
        if (state.cycle instanceof Error) throw state.cycle;
        return state.cycle ?? cycle(SLOT);
      }),
    projectCap: () => asked("projectCap", () => state.project ?? "review"),
    rangeImplementer: () =>
      asked("rangeImplementer", () => {
        if (state.implementer instanceof Error) throw state.implementer;
        return state.implementer ?? "claude-opus-5-5";
      }),
    pinRange: () => asked("pinRange", () => state.pin ?? ([A, B] as const)),
    redesignRounds: () =>
      asked("redesignRounds", () => {
        if (state.redesign instanceof Error) throw state.redesign;
        return state.redesign ?? CAPPED;
      }),
    cycleId: () => asked("cycleId", () => "c1"),
    append: (row, ready) =>
      asked("append", () => {
        ready();
        log.appended.push(row);
      }),
  };
  return { log, go: () => capTurn(turn, hooks), decide: () => decide(turn, hooks) };
}

void test("C0, C0b: a receipt flag or a close without --cap prints the cap command and reads nothing", () => {
  for (const flags of [
    { run_id: "r1" },
    { text_only: true },
    { rebase_from: "" },
    { forge_state: "x" },
  ]) {
    const { log, go } = run({ cap: true, ...flags });
    assert.equal(go(), 1, JSON.stringify(flags));
    assert.deepEqual([log.printed, log.calls], [[`action: run ${CAP}`], []]);
  }
  const { log, go } = run({ close_and_redesign: true, text_only: true });
  assert.equal(go(), 1);
  assert.deepEqual([log.printed, log.calls], [[`action: run ${CAP} --close-and-redesign`], []]);
});

void test("an unsafe injected cap limit fails before output or append", () => {
  const { log, go } = run({ cap: true }, { policy: { ...OPTIONS, max_rounds: 2 ** 53 } });
  assert.throws(go, { message: "repair Review-options.max_rounds and retry" });
  assert.deepEqual([log.printed, log.appended], [[], []]);
});

void test("C1: under the cap, the regular review resumes and nothing is written", () => {
  const { log, go } = run({ cap: true }, { rounds: [round("r1")] });
  assert.equal(go(), 3);
  const [line = "", ...rest] = log.printed;
  assert.deepEqual(rest, []);
  assert.ok(
    line.startsWith("action: review cap has not been reached (1/3); run orch.py select"),
    line,
  );
  assert.deepEqual(log.calls, [
    "lock",
    "refreshScope",
    "history",
    "correctionPolicy",
    "observeDecision",
  ]);
  assert.deepEqual(log.appended, []);
});

void test("C2a asks for the PR range, C2b prints the disabled correction, C3 holds the updated range", () => {
  const unranged = run({ cap: true, base: A }, { policy: ONCE });
  assert.equal(unranged.go(), 3);
  const range = '--base "$REVIEW_BASE" --head "$PR_HEAD" with the current PR range';
  assert.deepEqual(unranged.log.printed, [`action: run ${CAP} ${range}`]);
  assert.deepEqual([unranged.log.calls.at(-1), unranged.log.appended], ["observeDecision", []]);
  const v1 = run(
    { cap: true },
    { decision: { decision: "final-review", cap_v1: true, base: A, head: B } },
  );
  assert.equal(v1.go(), 3);
  assert.deepEqual(v1.log.printed, [`action: ${CORRECTION_DISABLED}`]);
  // Only a final review, or no decision, is v1's correction: a v1 ask reports.
  const ask = run({ cap: true }, { decision: { decision: "ask", cap_v1: true } });
  assert.equal(ask.go(), 0);
  assert.equal(ask.log.printed[0], "review cap: v1: ask");
  const final = { cap_decision: "land", base: A, head: B, run_id: "f1" };
  const decision = { decision: "final-review", worker_run: "f1", base: A, head: B };
  const held = run({ cap: true, head: C }, { decision, final, hold: "hold the patch" });
  assert.equal(held.go(), 3);
  assert.deepEqual(held.log.printed, ["action: hold the patch"]);
  const updated = run({ cap: true, head: C }, { decision, final });
  assert.equal(updated.go(), 3);
  assert.deepEqual(
    [updated.log.printed, updated.log.appended],
    [[`action: review ${A}..${C}`], []],
  );
});

void test("C4: --close-and-redesign records the close, inheriting the decision's ref identity", () => {
  const identity = { version: 1, kind: "local", namespace: "o/r", local_id: "v1" };
  const decision = {
    decision: "final-review",
    worker_run: "r9",
    base: A,
    head: B,
    ref_identity: identity,
  };
  const closed = run({ cap: true, close_and_redesign: true }, { decision });
  assert.equal(closed.go(), 0);
  const close = {
    event: "review-cap",
    repo: "o/r",
    ref: "v1",
    decision: "close-and-redesign",
    ts: NOW,
  };
  assert.deepEqual(closed.log.appended, [{ ref_identity: identity, ...close }]);
  assert.equal(closed.log.commits, 1);
  assert.deepEqual(closed.log.printed.slice(0, 2), [
    "review cap: v1: close-and-redesign",
    "redesign evidence for v1:",
  ]);
  // No decision yet: the close has no identity to inherit.
  const first = run({ cap: true, close_and_redesign: true });
  assert.equal(first.go(), 0);
  assert.deepEqual(first.log.appended, [close]);
});

void test("C4b, C6: asking first records ask; a first final review records its pinned range", () => {
  const ask = { ...OPTIONS, on_cap: "ask" };
  const asked = run({ cap: true, close_and_redesign: true }, { policy: ask });
  assert.equal(asked.go(), 0);
  const fresh = { event: "review-cap", repo: "o/r", ref: "v1", ts: NOW };
  assert.deepEqual(asked.log.appended, [{ ...fresh, decision: "ask", ts: NOW }]);
  assert.equal(asked.log.printed[0], "review cap: v1: ask");
  const pinned = run({ cap: true }, { pin: [C, B] });
  assert.equal(pinned.go(), 0);
  const decided = { ...fresh, decision: "final-review", base: C, head: B, cycle: "c1" };
  assert.deepEqual(pinned.log.appended, [decided]);
  assert.deepEqual(pinned.log.printed.slice(0, 2), [
    "review cap: v1: final-review",
    `review range: ${C}..${B} (full)`,
  ]);
});

void test("C5: pin_range's action holds; a corrected range records the moved decision", () => {
  const unpinned = run({ cap: true }, { pin: "run the cap with the current PR range" });
  assert.equal(unpinned.go(), 3);
  assert.deepEqual(
    [unpinned.log.printed, unpinned.log.appended],
    [["action: run the cap with the current PR range"], []],
  );
  const decision = {
    event: "review-cap",
    decision: "final-review",
    ref: "v1",
    repo: "o/r",
    base: A,
    head: B,
  };
  const moved = run({ cap: true, base: C }, { decision, pin: [C, B] });
  assert.equal(moved.go(), 0);
  const identity = { version: 1, kind: "local", namespace: "o/r", local_id: "v1" };
  assert.deepEqual(moved.log.appended, [{ ...decision, base: C, ref_identity: identity }]);
  // A new head on the same base moves the decision too.
  const pushed = run({ cap: true, head: C }, { decision, pin: [A, C] });
  assert.equal(pushed.go(), 0);
  assert.deepEqual(pushed.log.appended, [{ ...decision, head: C, ref_identity: identity }]);
  // The same range records nothing.
  const same = run({ cap: true, base: A }, { decision, pin: [A, B] });
  assert.equal(same.go(), 0);
  assert.deepEqual(same.log.appended, []);
});

void test("C7: a redesign read that raises prints the report's first line, unless a row would precede it", () => {
  const closed = { decision: "close-and-redesign", base: A, head: B };
  const failing = run({ cap: true }, { decision: closed, redesign: new PyValueError("bad row") });
  assert.throws(failing.go, PyValueError);
  assert.deepEqual(
    [failing.log.printed, failing.log.appended],
    [["review cap: v1: close-and-redesign"], []],
  );
  // Python would append the close, then raise: the port defers before the row.
  const decision = { decision: "final-review", worker_run: "r9", base: A, head: B };
  const after = run(
    { cap: true, close_and_redesign: true },
    { decision, redesign: new PyValueError("bad") },
  );
  assert.throws(after.go, Defer);
  assert.deepEqual([after.log.printed, after.log.appended, after.log.commits], [[], [], 0]);
});

void test("C7b: a final review that closes reads the redesign rounds; one that lands reads none", () => {
  const decision = { decision: "final-review", worker_run: "f1", base: A, head: B };
  const final = { cap_decision: "close-and-redesign", base: A, head: B, run_id: "f1" };
  const read = run({ cap: true }, { decision, final });
  assert.equal(read.go(), 0);
  assert.ok(read.log.calls.includes("redesignRounds"), String(read.log.calls));
  assert.deepEqual(read.log.printed.slice(0, 3), [
    "review cap: v1: close-and-redesign",
    "redesign evidence for v1:",
    "  r1 | findings",
  ]);
  const last = read.log.printed.at(-1) ?? "";
  assert.ok(last.includes("log --event friction") && last.includes("--run-id r3"), last);
  // Python printed the report's first line, then the read raised: the round restores ledger access.
  const failing = run({ cap: true }, { decision, final, redesign: new PyValueError("bad row") });
  assert.throws(failing.go, PyValueError);
  assert.deepEqual(
    [failing.log.printed, failing.log.appended],
    [["review cap: v1: close-and-redesign"], []],
  );
  // A final review that lands reads no rounds, even where reading them would raise.
  const landing = { ...final, cap_decision: "land" };
  const policy = { ...OPTIONS, after_cap_nonblocking: [] };
  const landed = run(
    { cap: true },
    { decision, final: landing, policy, redesign: new PyValueError("bad row") },
  );
  assert.equal(landed.go(), 0);
  assert.ok(!landed.log.calls.includes("redesignRounds"), String(landed.log.calls));
  assert.equal(landed.log.printed[0], "review cap: v1: land");
});

void test("a hook that defers leaves nothing written and nothing printed", () => {
  const close = { cap: true, close_and_redesign: true };
  const ranged = { cap: true, base: A, head: B };
  const scenarios: readonly [keyof DecideHooks, Row, State][] = [
    ["lock", { cap: true }, {}],
    ["refreshScope", { cap: true }, {}],
    ["history", { cap: true }, {}],
    ["correctionPolicy", { cap: true }, {}],
    ["observeDecision", { cap: true }, {}],
    ["patchHold", { cap: true, head: C }, { final: { cap_decision: "land", base: A, head: B } }],
    [
      "updatedRangeAction",
      { cap: true, head: C },
      { final: { cap_decision: "land", base: A, head: B } },
    ],
    ["pinRange", { cap: true }, {}],
    ["cycleId", { cap: true }, {}],
    ["redesignRounds", close, {}],
    ["append", close, {}],
    ["replayCycle", ranged, { policy: ONCE }],
    ["projectCap", ranged, { policy: ONCE }],
    ["rangeImplementer", ranged, { policy: ONCE, cycle: cycle({ ...SLOT, worker_run: "w1" }) }],
    [
      "append",
      ranged,
      { policy: ONCE, cycle: cycle(SLOT, { changed: true }), project: "continue" },
    ],
  ];
  for (const [hook, a, state] of scenarios) {
    const { log, go } = run(a, state, hook);
    assert.throws(go, Defer, hook);
    assert.ok(log.calls.includes(hook), hook);
    assert.deepEqual([log.printed, log.appended, log.commits], [[], [], 0], hook);
  }
});

void test("decide reads the recorded ref: the decision's, else the last round's", () => {
  const { log, decide: decided } = run({ cap: true }, { rounds: [round("r1", { ref: "PR-7" })] });
  assert.equal(decided(), 3);
  const [line = ""] = log.printed;
  assert.ok(line.includes("--ref PR-7"), line);
});

const RANGED = { cap: true, base: A, head: B };
const COMMON = `--ref v1 --repo-dir /repo --base ${A} --head ${B}`;

void test("C2a: a changed cycle records its slot, then prints the pending step after it", () => {
  const selected = { ...SLOT, selection: "sel-1" };
  const { log, go } = run(RANGED, {
    policy: ONCE,
    cycle: cycle(selected, { changed: true }),
    project: "dispatch",
  });
  assert.equal(go(), 0);
  assert.deepEqual(log.appended, [{ ...selected, ts: NOW }]);
  const dispatch = `orch.py dispatch-check --final-review ${COMMON} --selection sel-1 --observed sel-1.json`;
  assert.deepEqual(log.printed, [`action: run ${dispatch}`]);
  assert.deepEqual(
    [log.calls.slice(-3), log.commits],
    [["replayCycle", "projectCap", "append"], 1],
  );
});

void test("C2a: an unchanged cycle prints the step its projection names and records nothing", () => {
  const steps: readonly [string, Row, string][] = [
    ["recover", SLOT, `select ${A}..${B}`],
    ["continue", SLOT, "rerun land-check for the recorded final verdict"],
    ["redesign", SLOT, "rerun land-check for the recorded final verdict"],
  ];
  for (const [project, slot, step] of steps) {
    const { log, go } = run(RANGED, { policy: ONCE, cycle: cycle(slot), project });
    assert.equal(go(), 0, project);
    assert.deepEqual([log.printed, log.appended], [[`action: ${step}`], []], project);
  }
  const land = `orch.py land-check --repo /repo --repo-name o/r --ref v1 --base ${A} --head ${B} --risk high`;
  const record = (identity: string) =>
    `orch.py review-round --repo-name o/r ${COMMON} ${identity} --implementer claude-opus-5-5 ` +
    '--from-report "$REVIEW_REPORT" --evidence "$REVIEW_EVIDENCE"';
  const worker = run(RANGED, { policy: ONCE, cycle: cycle({ ...SLOT, worker_run: "w 1" }) });
  assert.equal(worker.go(), 0);
  const reviewer = `--run-id 'w 1' --reviewer "$REVIEWER"`;
  assert.deepEqual(worker.log.printed, [
    `action: worker 'w 1'; run ${record(reviewer)}; run ${land}`,
  ]);
  const bound = { ...SLOT, worker_run: "w1", selection: "sel-1" };
  const chosen = run(RANGED, { policy: ONCE, cycle: cycle(bound) });
  assert.equal(chosen.go(), 0);
  assert.deepEqual(chosen.log.printed, [
    `action: worker w1; run ${record("--selection sel-1")}; run ${land}`,
  ]);
  // `_range_implementer`'s ValueError is the step.
  const state = { policy: ONCE, cycle: cycle(bound), implementer: new PyValueError("restore it") };
  const refused = run(RANGED, state);
  assert.equal(refused.go(), 0);
  assert.deepEqual(refused.log.printed, ["action: restore it"]);
});

void test("C2a: a final verdict continues into the patch hold and the report", () => {
  const final = {
    event: "review-round",
    cap_decision: "land",
    run_id: "w1",
    result: "clean",
    base: A,
    head: B,
  };
  const slot = { ...SLOT, worker_run: "w1" };
  const landed = run(RANGED, { policy: ONCE, cycle: cycle(slot, { final }) });
  assert.equal(landed.go(), 0);
  assert.equal(landed.log.printed[0], "review cap: v1: land");
  assert.deepEqual(landed.log.appended, []);
  const moved = run({ ...RANGED, head: C }, { policy: ONCE, cycle: cycle(slot, { final }) });
  assert.equal(moved.go(), 3);
  assert.deepEqual(moved.log.printed, [`action: review ${A}..${C}`]);
});

void test("C2a: what would raise or append twice after the slot row defers before it", () => {
  const changed = cycle(SLOT, { changed: true });
  const failing = run(RANGED, {
    policy: ONCE,
    cycle: changed,
    implementer: new PyOSError("ledger"),
  });
  assert.throws(failing.go, Defer);
  assert.deepEqual([failing.log.printed, failing.log.appended, failing.log.commits], [[], [], 0]);
  // Unchanged, the read error is Python's: nothing was written before it.
  const raised = run(RANGED, { policy: ONCE, implementer: new PyOSError("ledger") });
  assert.throws(raised.go, PyOSError);
  assert.deepEqual([raised.log.printed, raised.log.appended], [[], []]);
  const replayed = run(RANGED, { policy: ONCE, cycle: new PyValueError("restore the cycle") });
  assert.throws(replayed.go, PyValueError);
  assert.deepEqual([replayed.log.printed, replayed.log.appended], [[], []]);
  // A changed cycle never has a final verdict in Python; one that did would append twice.
  const final = { cap_decision: "land", run_id: "w1", base: A, head: B };
  const twice = run(RANGED, { policy: ONCE, cycle: cycle(SLOT, { changed: true, final }) });
  assert.throws(twice.go, Defer);
  assert.deepEqual([twice.log.printed, twice.log.appended], [[], []]);
});
