// Differential test against the Python oracle for A4a (#617): Python's real `decide`
// (orch_review_cap.py) and `_inspect_review`'s close branch, with the reviews lock, the history, the
// correction policy, the identity router, the patch hold, the range pin, the redesign rounds, the cycle
// ID and the append stubbed and recorded, against `capTurn` with hooks that answer the same. Each side
// returns its exit code, stdout and hook calls, or what it raised with the stdout before it.
import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import { PyOSError, PyValueError } from "../landing/forge/errors.ts";
import { capTurn, PythonRaises } from "./entry.ts";
import type { DecideHooks, Row } from "./entry.ts";
import { Defer } from "./report-text.ts";
import { A, B, C, python, sample } from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";

const body = String.raw`
import argparse, contextlib, io
parser = mod("orch_cli").build_parser(core)
correction = mod("orch_review_correction")
update = mod("orch_cap_update")
router = mod("orch_identity_shadow_router")
FIXED = datetime.datetime(2026, 12, 23, 10, 0, 0, tzinfo=datetime.timezone.utc)
# An existing directory: decide creates the ledger's, and every write is stubbed.
LEDGER = os.path.abspath("ledger.jsonl")
MISSING = object()

@contextlib.contextmanager
def patched(target, **fakes):
    saved = {name: vars(target).get(name, MISSING) for name in fakes}
    for name, fake in fakes.items():
        setattr(target, name, fake)
    try:
        yield
    finally:
        for name, value in saved.items():
            if value is MISSING:
                delattr(target, name)
            else:
                setattr(target, name, value)

def parse(argv):
    try:
        with contextlib.redirect_stderr(io.StringIO()):
            return vars(parser.parse_args(argv))
    except (SystemExit, Exception):
        return None

@contextlib.contextmanager
def lock(path):
    note("lock", None)
    yield

def decide_op(ns, st):
    del calls[:]
    a = argparse.Namespace(**ns)

    def history(core_, path, repo, ref, assets, entries=None, *, snapshots=None):
        return note("history", copy.deepcopy((st["rounds"], st["decision"], st["final"])))

    def policy(core_, a_, root, assets, options):
        note("correctionPolicy", None)
        if isinstance(st["policy"], str):
            raise ValueError(st["policy"])
        return options

    def pin(core_, a_, root, repo, ref, assets, decision):
        note("pinRange", None, ref)
        if isinstance(st["pin"], str):
            core._action(st["pin"])
            return None
        return tuple(st["pin"])

    def redesign(core_, path, assets, repo, ref):
        note("redesignRounds", None, ref)
        if isinstance(st["redesign"], str):
            raise ValueError(st["redesign"])
        return copy.deepcopy(st["redesign"])

    receipt_fields = (getattr(a, "adjudicate", None), a.result, a.reviewer, a.implementer, a.report, a.finding_class,
                      a.rebase_from is not None, a.merge_from is not None, a.evidence, a.dirty, a.resolves, a.from_report,
                      core._opt_str(a, "forge_state"))
    out = io.StringIO()
    try:
        with patched(core, _reviews_lock=lock, _append_ledger=lambda path, row: note("append", None, row)), \
                patched(cap, history=history, refresh_locked_scope=lambda core_: note("refreshScope", None),
                        updated_range_action=lambda core_, a_, root, repo, ref, final, base, head:
                            note("updatedRangeAction", f"review {base}..{head}", ref, base, head),
                        redesign_rounds=redesign, uuid4=lambda: note("cycleId", types.SimpleNamespace(hex="c1"))), \
                patched(correction, policy=policy), \
                patched(update, pin_range=pin, patch_hold=lambda core_, a_, root, repo, ref, final, base, head:
                            note("patchHold", st["hold"], ref, base, head)), \
                patched(router, observe_decision=lambda core_, reader, **kw: note("observeDecision", None, kw["active_allow"])), \
                contextlib.redirect_stdout(out):
            if a.cap:
                rc = cap.decide(core, a, "/repo", "o/r", a.ref, LEDGER, {}, copy.deepcopy(st["options"]), FIXED,
                                receipt_fields)
            else:
                rc = rounds._inspect_review(core, a, receipt_fields, "/repo", "o/r", a.ref, {}, None, LEDGER, {})
    except Exception as exc:
        return {"raised": type(exc).__name__, "message": str(exc), "out": out.getvalue(), "calls": list(calls)}
    return {"rc": rc, "out": out.getvalue(), "calls": list(calls)}

OPS = {"parse": parse, "decide": decide_op}
`;

const NOW = "2026-12-23T10:00:00+00:00";
/** Python's `_review_options` defaults, as the policy reads them. */
const DEFAULTS: Row = {
  block_other_in_delta: false,
  max_orchestrator_hard_adjudications: 2,
  followup_target: null,
  chain_automatic_merges: true,
  post_cap_fix_review: "never",
  max_rounds: 3,
  round_counting: "patch",
  on_cap: "final-review",
  stop_on_regression: true,
  block_followups_before_cap: false,
  after_cap_blocking: ["regression-vs-base", "security", "data-loss"],
  after_cap_nonblocking: ["follow-up", "accepted-risk"],
  max_self_passes: 2,
  cross_family_high_risk: false,
  scoped_cross_family_requirement: null,
  allow_authorized_exception: false,
};

interface CapState {
  readonly rounds: readonly Row[];
  readonly decision: Row;
  readonly final: Row;
  readonly options: Row;
  /** The ValueError `correction.policy` raises, else null. */
  readonly policy: string | null;
  readonly hold: string | null;
  /** `pin_range`'s range, or the action it prints instead. */
  readonly pin: readonly [string, string] | string;
  /** The redesign rounds, or the ValueError reading them raises. */
  readonly redesign: readonly Row[] | string;
}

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
const cap = (decision: string, extra: Row = {}): Row => ({
  event: "review-cap",
  repo: "o/r",
  ref: "v1",
  decision,
  base: A,
  head: B,
  cycle: "c0",
  ts: "2026-12-22T09:00:00+00:00",
  ...extra,
});
const IDENTITY = { version: 1, kind: "local", namespace: "o/r", local_id: "v1" };
const LAND = {
  event: "review-round",
  cap_decision: "land",
  run_id: "f1",
  result: "clean",
  base: A,
  head: B,
};
/** A final review whose verdict closes: the report prints the redesign rounds it reads. */
const REDESIGN = { ...LAND, cap_decision: "close-and-redesign", result: "findings" };

const pick = <T>(...values: T[]) => fc.constantFrom(...values);
/** Mostly the first choice, sometimes one of the others. */
const mostly = <T>(first: T, ...others: T[]): fc.Arbitrary<T> =>
  fc.oneof({ weight: 6, arbitrary: fc.constant(first) }, { weight: 4, arbitrary: pick(...others) });
const seldom = (...choices: (readonly string[])[]): fc.Arbitrary<readonly string[]> =>
  fc.oneof(
    { weight: 12, arbitrary: fc.constant([]) },
    { weight: 2, arbitrary: fc.constantFrom(...choices) },
  );

const argvArb = fc
  .record({
    harness: seldom(["--harness", "codex"]),
    ref: mostly(["--ref", "v1"], ["--ref", "PR-7"]),
    step: fc.oneof(
      { weight: 16, arbitrary: fc.constant(["--cap"]) },
      { weight: 5, arbitrary: fc.constant(["--cap", "--close-and-redesign"]) },
      { weight: 1, arbitrary: fc.constant(["--close-and-redesign"]) },
    ),
    base: seldom(["--base", A], ["--base", C]),
    head: seldom(["--head", B], ["--head", C]),
    receipt: seldom(
      ["--run-id", "r1"],
      ["--text-only"],
      ["--brief"],
      ["--self"],
      ["--result", "clean"],
      ["--rebase-from", A],
      ["--merge-from", A],
      ["--forge-state", "s.json"],
      ["--resolves", "r0"],
      ["--evidence", "ci"],
      ["--dirty"],
      ["--adjudicate"],
      ["--reviewer", "p:m@high"],
      ["--implementer", "claude-opus-5-5"],
      ["--report", "https://github.com/o/r/pull/7#r"],
      ["--finding-class", "security=1"],
      ["--from-report", "r.md"],
    ),
    preserve: seldom(["--assets", "a.yaml"], ["--ledger", "l.jsonl"], ["--catalog", "c.yaml"]),
  })
  .map(({ harness, ...rest }) => [...harness, "review-round", ...Object.values(rest).flat()]);

const roundsArb = fc.array(
  fc.record({
    id: pick("r1", "r2", "r3", "r4"),
    extra: pick<Row>(
      {},
      { charge_v1: 0, patch_id: "p1" },
      { patch_id: "p2" },
      { ref: "PR-7" },
      { report: "https://x/r", evidence: ["ci", "lint"] },
      { cap_decision: "land" },
    ),
  }),
  { maxLength: 5 },
);
const stateArb: fc.Arbitrary<CapState> = fc.record({
  rounds: fc.oneof(
    {
      weight: 8,
      arbitrary: roundsArb.map((rows) => rows.map(({ id, extra }) => round(id, extra))),
    },
    { weight: 1, arbitrary: fc.constant([round("r1", { _transferred: "v2" }), round("r2")]) },
  ),
  decision: fc.oneof(
    { weight: 10, arbitrary: fc.constant({}) },
    {
      weight: 10,
      arbitrary: pick(
        cap("final-review"),
        cap("final-review", { worker_run: "w1" }),
        cap("final-review", { cap_v1: true }),
        cap("final-review", { ref_identity: IDENTITY }),
        cap("final-review", { ref: "PR-9" }),
        { ...cap("final-review"), ref: undefined },
        cap("close-and-redesign"),
        cap("ask"),
        cap("ask", { cap_v1: true }),
      ),
    },
    {
      weight: 1,
      arbitrary: pick(
        cap("final-review", { ref: "https://github.com/o/r/pull/7" }),
        cap("final-review", { base: undefined }),
      ),
    },
  ),
  final: mostly<Row>(
    {},
    LAND,
    { ...LAND, result: "findings", finding_classes: { "follow-up": 1 }, red_ci: true },
    { ...LAND, head: C },
    REDESIGN,
  ),
  options: fc
    .record({
      max_rounds: mostly(3, 1, 2, 0),
      on_cap: mostly("final-review", "ask", "close-and-redesign"),
      post_cap_fix_review: fc.oneof(
        { weight: 60, arbitrary: fc.constant("never") },
        { weight: 1, arbitrary: fc.constant("once") },
      ),
      round_counting: pick("patch", "review"),
    })
    .map((chosen) => ({ ...DEFAULTS, ...chosen })),
  policy: mostly<string | null>(null, "repair Review-options.post_cap_fix_review"),
  hold: mostly<string | null>(null, "hold the patch until its review"),
  pin: mostly<readonly [string, string] | string>(
    [A, B],
    [C, B],
    [A, C],
    "run the cap with the current PR range",
  ),
  redesign: mostly<readonly Row[] | string>(
    [round("r1", { report: "https://x/r1" }), round("r2", { evidence: ["ci"] })],
    [],
    "repair malformed review ledger row in l line 2",
  ),
});

// JSON drops `undefined` keys, as Python never sees them: the state crosses the same way to both sides.
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** `capTurn` with hooks that answer from `state`, as `decide_op` stubs Python's. */
function decideOp(ns: Row, state: CapState): Row {
  const [calls, lines]: [unknown[][], string[]] = [[], []];
  const note = <T>(value: T, ...call: unknown[]): T => {
    calls.push(plain(call));
    return value;
  };
  const hooks: DecideHooks = {
    lock: (work) => {
      note(undefined, "lock");
      return work();
    },
    refreshScope: () => note(undefined, "refreshScope"),
    history: () => {
      const { rounds, decision, final } = plain(state);
      return note({ rounds, decision, final, snapshots: [] }, "history");
    },
    correctionPolicy: (options) => note(state.policy ?? options, "correctionPolicy"),
    observeDecision: (allow) => note(undefined, "observeDecision", allow),
    patchHold: (ref, _final, base, head) =>
      note(state.hold ?? undefined, "patchHold", ref, base, head),
    updatedRangeAction: (ref, _final, base, head) =>
      note(`review ${String(base)}..${String(head)}`, "updatedRangeAction", ref, base, head),
    pinRange: (ref) => note(state.pin, "pinRange", ref),
    redesignRounds: (ref) => {
      note(undefined, "redesignRounds", ref);
      if (typeof state.redesign === "string") throw new PyValueError(state.redesign);
      return plain(state.redesign);
    },
    cycleId: () => note("c1", "cycleId"),
    append: (row, ready) => {
      ready();
      note(undefined, "append", row);
    },
  };
  const turn = {
    a: ns,
    root: "/repo",
    repo: "o/r",
    ref: ns.ref as string,
    path: "/ledger.jsonl",
    assets: { map: new Map(), text: "" },
    options: plain(state.options),
    now: NOW,
    out: {
      print: (line: string) => void lines.push(line),
      write: (change: () => void) => change(),
      commit: () => undefined,
    },
  };
  const printed = () => lines.map((line) => line + "\n").join("");
  try {
    const rc = capTurn(turn, hooks);
    return { rc, out: printed(), calls };
  } catch (error) {
    if (error instanceof Defer) {
      const appended = calls.some(([name]) => name === "append");
      return { defer: error.message, out: printed(), appended };
    }
    if (error instanceof PyValueError || error instanceof PyOSError) {
      const raised = error instanceof PyOSError ? "OSError" : "ValueError";
      return { raised, message: error.message, out: printed(), calls };
    }
    if (error instanceof PythonRaises) return { raised: error.python, out: printed(), calls };
    throw error;
  }
}

/**
 * The calls without the redesign reads, then those reads: Python's report reads the rounds after its
 * row, the port before it, so the read moves and nothing else does.
 */
const ordered = (calls: unknown) => {
  const list = calls as readonly (readonly unknown[])[];
  const read = ([name]: readonly unknown[]) => name === "redesignRounds";
  return [list.filter((call) => !read(call)), list.filter(read)];
};

const FAMILY: Readonly<Record<string, string>> = { UnicodeDecodeError: "ValueError" };

/** Where the port defers by design; anything else is a gap. */
const DEFERS = new Set([
  "the post-cap correction cycle is not ported",
  "the cap report raises after its row",
  "the inherited ref identity needs the claim rules",
]);

function compared(argv: readonly string[], want: Row, got: Row, defers: Map<string, number>) {
  const label = JSON.stringify([argv, want]);
  if (typeof got.defer === "string") {
    assert.ok(DEFERS.has(got.defer), `${got.defer}: ${label}`);
    // A deferred decision hands the whole command back to Python: it printed and wrote nothing.
    assert.deepEqual([got.out, got.appended], ["", false], label);
    defers.set(got.defer, (defers.get(got.defer) ?? 0) + 1);
    // The report that raises after its row: Python wrote the row, then raised.
    if (got.defer === "the cap report raises after its row") assert.ok("raised" in want, label);
    return;
  }
  if (typeof got.raised === "string") {
    const raised = want.raised as string;
    assert.equal(got.raised, FAMILY[raised] ?? raised, label);
    if (got.message !== undefined) assert.equal(got.message, want.message, label);
  } else assert.equal(got.rc, want.rc, label);
  assert.equal(got.out, want.out, label);
  assert.deepEqual(ordered(got.calls), ordered(want.calls), label);
}

const BASE: CapState = {
  rounds: [round("r1"), round("r2"), round("r3")],
  decision: {},
  final: {},
  options: DEFAULTS,
  policy: null,
  hold: null,
  pin: [A, B],
  redesign: [round("r1")],
};
// The plan's cases (C0-C7), each once.
const EDGES: readonly (readonly [readonly string[], CapState])[] = [
  [["review-round", "--ref", "v1", "--cap", "--run-id", "r1"], BASE],
  [["review-round", "--ref", "v1", "--close-and-redesign", "--brief"], BASE],
  [["review-round", "--ref", "v1", "--cap"], { ...BASE, rounds: [round("r1")] }],
  [
    ["review-round", "--ref", "v1", "--cap"],
    { ...BASE, decision: cap("final-review", { cap_v1: true }) },
  ],
  [
    ["review-round", "--ref", "v1", "--cap", "--head", C],
    { ...BASE, decision: cap("final-review", { worker_run: "f1" }), final: LAND },
  ],
  [
    ["review-round", "--ref", "v1", "--cap", "--head", C],
    {
      ...BASE,
      decision: cap("final-review"),
      final: LAND,
      hold: "hold the patch until its review",
    },
  ],
  [
    ["review-round", "--ref", "v1", "--cap", "--close-and-redesign"],
    { ...BASE, decision: cap("final-review", { ref_identity: IDENTITY }) },
  ],
  [["review-round", "--ref", "v1", "--cap", "--close-and-redesign"], BASE],
  [
    ["review-round", "--ref", "v1", "--cap", "--close-and-redesign"],
    { ...BASE, options: { ...DEFAULTS, on_cap: "ask" } },
  ],
  [["review-round", "--ref", "v1", "--cap"], { ...BASE, pin: [C, B] }],
  [
    ["review-round", "--ref", "v1", "--cap"],
    { ...BASE, pin: "run the cap with the current PR range" },
  ],
  [
    ["review-round", "--ref", "v1", "--cap", "--base", C],
    { ...BASE, decision: cap("final-review"), pin: [C, B] },
  ],
  [
    ["review-round", "--ref", "v1", "--cap", "--base", A],
    { ...BASE, decision: cap("final-review") },
  ],
  [
    ["review-round", "--ref", "v1", "--cap"],
    { ...BASE, decision: cap("close-and-redesign"), redesign: "bad row" },
  ],
  [
    ["review-round", "--ref", "v1", "--cap"],
    { ...BASE, final: LAND, decision: cap("final-review", { worker_run: "f1" }) },
  ],
  // A final review that closes reads the redesign rounds, which print, or raise after the first line;
  // one that lands reads none, even where reading them would raise.
  [
    ["review-round", "--ref", "v1", "--cap"],
    { ...BASE, final: REDESIGN, decision: cap("final-review", { worker_run: "f1" }) },
  ],
  [
    ["review-round", "--ref", "v1", "--cap"],
    {
      ...BASE,
      final: REDESIGN,
      decision: cap("final-review", { worker_run: "f1" }),
      redesign: "repair malformed review ledger row in l line 2",
    },
  ],
  [
    ["review-round", "--ref", "v1", "--cap"],
    {
      ...BASE,
      final: LAND,
      decision: cap("final-review", { worker_run: "f1" }),
      redesign: "repair malformed review ledger row in l line 2",
    },
  ],
  [["review-round", "--ref", "v1", "--cap"], { ...BASE, options: { ...DEFAULTS, max_rounds: 0 } }],
  [["review-round", "--ref", "v1", "--cap"], { ...BASE, policy: "repair the correction policy" }],
  [
    ["review-round", "--ref", "v1", "--cap"],
    { ...BASE, options: { ...DEFAULTS, post_cap_fix_review: "once" } },
  ],
];

void test("review-round --cap and --close-and-redesign match Python's decide and inspection", () => {
  const cases = [...EDGES, ...sample(fc.tuple(argvArb, stateArb), 900, 617_44)].map(
    ([argv, state]) => [argv, plain(state)] as const,
  );
  const namespaces = python(
    body,
    cases.map(([argv]): Op => ["parse", argv]),
  ).map((answer) => (answer as unknown[])[1] as Row | null);
  const kept = cases.flatMap(([argv, state], at) => {
    const ns = namespaces[at];
    return ns === null || ns === undefined ? [] : [[argv, ns, state] as const];
  });
  assert.ok(kept.length > cases.length * 0.9, `${kept.length} of ${cases.length} parsed`);
  const answers = python(
    body,
    kept.map(([, ns, state]): Op => ["decide", ns, state]),
  );
  const defers = new Map<string, number>();
  const seen = new Set<string>();
  for (const [at, [argv, ns, state]] of kept.entries()) {
    const want = (answers[at] as unknown[])[1] as Row;
    const got = decideOp(ns, state);
    compared(argv, want, got, defers);
    for (const line of String(want.out).split("\n")) seen.add(line.slice(0, 40));
    if (typeof want.raised === "string") seen.add(`raised ${want.raised}`);
  }
  const deferred = [...defers.values()].reduce((sum, count) => sum + count, 0);
  assert.ok(deferred < kept.length * 0.05, `${deferred} of ${kept.length} deferred`);
  for (const reason of DEFERS) assert.ok(defers.has(reason), reason);
  // The oracle reached every case: the cap commands, each refusal, each report and both raises.
  for (const start of [
    "action: run orch.py review-round --cap --ref",
    "action: review cap has not been reached (",
    "action: restore post_cap_fix_review to on",
    "action: hold the patch until its review",
    "action: review " + A.slice(0, 32),
    "action: run the cap with the current PR r",
    "review cap: v1: close-and-redesign",
    "redesign evidence for v1:",
    "review cap: v1: ask",
    "review cap: v1: land",
    "review cap: v1: final-review",
    "review range: " + A.slice(0, 26),
    "raised ValueError",
    "raised KeyError",
  ])
    assert.ok(seen.has(start.slice(0, 40)), start);
});
