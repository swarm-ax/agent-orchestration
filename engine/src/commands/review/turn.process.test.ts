// Differential test for one reviewer turn against the real _record_review: its I/O steps (including
// bind_staged, _merge_request, the target read, the cap history and the correction cycle) are recording
// stubs, require_coordinates, ordinary_budget and check_divergence are real, and it stops at
// validate_review_evidence. A new turn's cap step is the cap-flow differential's. Then linear-work
// checks for the turn rules, by counted work.
import { test } from "node:test";

import fc from "fast-check";

import {
  capStep,
  historical,
  movedReview,
  pyEquals,
  rebaseReviewRange,
  reviewTurn,
  roundEvidence,
  truthy,
} from "./entry.ts";
import type { CapHistory, CapHooks, Cycle, Peer, Row, TurnInput } from "./entry.ts";
import {
  A,
  B,
  C,
  D,
  ODD_KEYS,
  assertLinear,
  compare,
  counted,
  json,
  own,
  mostly,
  peerSlots,
  rarely,
  rebaseValue,
  recordArb,
  recorder,
  rowArb,
  sample,
  sha,
  variant,
} from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";

const body = String.raw`
tmp = tempfile.mkdtemp()
ledger = os.path.join(tmp, "ledger.jsonl")
state, seen = {}, {}

class Reached(Exception):
    pass

def rows_stub(core, path, repo, ref, *, peers, **kwargs):
    for slot, run, row in state["peers"]:
        peers[(slot, run)] = row
    return state["rows"]

def evidence_stub(core, effective, n, rows, explicit, repo_dir, catalog, options, path, names, aliases, runs, *rest):
    seen.update(effective=copy.deepcopy(effective), n=n, implementers=sorted(runs), requested=rest[2])

def failed(found):
    if isinstance(found, str):
        raise ValueError(found)
    return found

def merge_stub(core, repo_dir, record, command_args):
    old = record["old_base"], record["old_head"]
    requested = record["base"], record["head"]
    note("mergeRequest", None, record)
    record["old_base"], record["old_head"] = failed(state["merge"])
    return requested

def bind_stub(core, root, record, previous):
    note("bindCandidate", None, record, previous)
    record.update(failed(state["bound"]))

SAME = object()

def gather_stub(core, a, root, assets):
    note("sameTarget", None)
    return SAME if failed(state["target"]) else object()

def inputs_stub(core, path, record, effective, *rest):
    seen["resolves"] = effective.get("resolves")
    raise Reached()

rounds._review_rows = rows_stub
rounds._review_commit = lambda core, root, revision: note("checkoutHead", state["checkout"])
rounds._review_history_context = lambda *args: note("historyContext", dict(state["context"]))
rounds._review_author_runs = lambda *args, **kwargs: note("implementerRuns", set(state["implementers"]))
rounds._merge_request = merge_stub
rounds._report_inputs = inputs_stub
core._review_deltas._has_full_coverage = lambda reviews, base, delta: note(
    "fullCoverage", state["coverage"], [row for _, row in reviews], base, delta)
core._repo_identity.checkout_identity = lambda *args, **kwargs: set()
core._repo_identity.ref_rows = lambda *args, **kwargs: None
cap.refresh_locked_scope = lambda core, _inv=None: False
cap.validate_new_round = lambda *args: ([], None, None)

def history_stub(core, path, repo, ref, assets, *, snapshots):
    note("history", None)
    snapshots.extend(state["cap"]["snapshots"])
    return state["cap"]["rounds"], state["cap"]["decision"], state["cap"]["final"]

cap.history = history_stub
mod("orch_review_adjudicate").prepare_adjudications = lambda *args: []
mod("orch_review_receipts").validate_review_evidence = evidence_stub
mod("orch_review_manifest").attach_manifest = lambda *args: None
mod("orch_review_identity_reporting")._record_review_ci = lambda *args: ([], [])
mod("orch_review_candidate").bind_staged = bind_stub
mod("orch_gate_target").gather = gather_stub
correction = mod("orch_review_correction")
correction.policy = lambda core, a, root, assets, options: failed(
    note("correctionPolicy", state["cap"]["policy"], options))
correction.replay_cycle = lambda core, a, root, repo, ref, rounds, snapshots, current: failed(
    note("replayCycle", state["cap"]["cycle"], rounds, snapshots, current))
correction.validate = lambda core, a, path, root, assets, current, effective, cycle: failed(
    note("validateCycle", state["cap"]["held"], effective, cycle, current))

def turn(record, rows, peers, rebase, merge, options, adjudicate, hooks):
    state.update(rows=rows, peers=peers, **hooks)
    del calls[:]
    seen.clear()
    args = types.SimpleNamespace(adjudicate=adjudicate, _review_target=SAME)
    if hooks["coordinates"] is not None:
        # The CLI always sets both coordinates; an absent one reads as None.
        given = hooks["coordinates"]
        args._coordinates = types.SimpleNamespace(base=given.get("base"), head=given.get("head"))
    try:
        rounds._record_review(core, ledger, record, datetime.datetime(2026, 1, 1), 0, {}, tmp, rebase_from=rebase,
                              merge_from=merge, catalog=None, assets=None, options=options, command_args=args, retry=retry)
    except Reached:
        return ["turn", seen["n"], seen["implementers"], seen["effective"], seen["resolves"], record, seen["requested"],
                list(calls)]
    except ValueError as exc:
        return ["invalid", str(exc), list(calls)]
    return ["returned"]

OPS = {"turn": turn}
`;

/** The repeated-turn cap hooks, recording into `calls` as the Python stubs do. */
function capHooks(cap: Row, calls: unknown[][]): CapHooks {
  const note = <T>(value: unknown, ...call: unknown[]): T => (calls.push(json(call)), value as T);
  const used: Partial<CapHooks> = {
    history: () => note<CapHistory>({ ...cap }, "history"),
    correctionPolicy: (options) => note(cap.policy, "correctionPolicy", options),
    replayCycle: (seen, current) =>
      note<Cycle | string>(cap.cycle, "replayCycle", seen.rounds, seen.snapshots, current),
    validateCycle: (row, cycle, current) =>
      note(cap.held ?? undefined, "validateCycle", row, cycle, current),
  };
  return new Proxy(used, {
    get: (hooks, key: keyof CapHooks) =>
      hooks[key] ??
      (() => {
        throw new Error(`a repeated turn does not call ${key}`);
      }),
  }) as CapHooks;
}

function localTurn(...args: unknown[]): unknown {
  const [record, rows, peers, rebaseFrom, mergeFrom, options, adjudicate, state] = args;
  const { calls, hooks } = recorder(state as Row);
  const { coordinates } = state as { coordinates: Row | null };
  const input: TurnInput = {
    record: record as Row,
    rows: rows as Row[],
    peers: (peers as [unknown, string | null, Row][]).map(([ref, run, row]): Peer => [
      ref,
      run ?? undefined,
      row,
    ]),
    rebaseFrom: (rebaseFrom as string | null) ?? undefined,
    mergeFrom: (mergeFrom as string | null) ?? undefined,
    options: options as Row,
    adjudicate: adjudicate === true,
    coordinates: coordinates ?? undefined,
  };
  const answer = reviewTurn(input, hooks);
  if (answer.kind === "invalid") return ["invalid", answer.message, calls];
  let { effective } = answer;
  if (truthy(answer.previous)) {
    const cap = capHooks((state as Row).cap as Row, calls);
    const step = capStep(answer.previous, effective, input.options, input.coordinates, cap);
    if (step.kind === "invalid") return ["invalid", step.message, calls];
    effective = step.row;
  }
  // Python then records `[*saved, *added]` for --resolves; the oracle reads it there.
  const explicit = (answer.record.resolves ?? []) as unknown[];
  const resolves =
    explicit.length > 0 ? [...answer.saved, ...answer.added] : (effective.resolves ?? null);
  const runs = Array.from(answer.implementers).sort();
  const requested = answer.requested ?? null;
  return ["turn", answer.n, runs, effective, resolves, answer.record, requested, calls];
}

const ONCE = { on_cap: "final-review", post_cap_fix_review: "once", max_rounds: 3 };
// Prior rounds whose security findings rise: a third rising round diverges.
const RISING = [1, 2].map((count) => ({
  run_id: `r${count - 1}`,
  result: "findings",
  finding_classes: { security: count },
}));
const capState = fc.record({
  rounds: fc.oneof(fc.constant(RISING), fc.array(rowArb, { maxLength: 3 })),
  decision: fc.constant({}),
  final: fc.constant({}),
  snapshots: fc.constantFrom([], [{ ref: "main" }]),
  policy: mostly<Row | string>(
    ONCE,
    { ...ONCE, on_cap: "stop" },
    { ...ONCE, max_rounds: 0 },
    { ...ONCE, max_rounds: "x" },
    "the correction policy holds",
  ),
  cycle: mostly<Row | string>({ slot: { cycle: "c1" }, final: {} }, "the cycle replay refuses"),
  held: mostly<string | null>(null, "the final review holds"),
});
const hookState = fc.record({
  checkout: fc.constantFrom(null, "", sha("e")),
  context: fc.constantFrom(
    {},
    { implementer: "i1" },
    { risk: "low" },
    { result: "clean" },
    own("__proto__", "i1"),
    own("constructor", "i1"),
  ),
  implementers: fc.constantFrom([], ["r2"], ["r1", "r%31"]),
  coverage: fc.boolean(),
  bound: mostly<Row | string>(
    {},
    { candidate_parent: C, candidate_sha256: "f".repeat(64) },
    "rebind",
  ),
  merge: mostly<unknown>([C, D], "review the full range"),
  target: mostly<unknown>(true, false, "gather failed"),
  coordinates: mostly<Row | null>(
    { base: A, head: B },
    null,
    { base: "", head: B },
    { base: A, head: "bogus" },
    { base: A, head: null },
  ),
  cap: capState,
});
const optionsArb = fc.constantFrom(
  ...Array.from({ length: 10 }, () => ({})),
  { chain_automatic_merges: true },
  { chain_automatic_merges: false },
  { post_cap_fix_review: "off" },
  { post_cap_fix_review: "once" },
);
const turnArb = recordArb.chain((record) =>
  fc
    .tuple(
      fc.array(
        fc
          .tuple(fc.oneof(rowArb, variant(record)), rarely(fc.constantFrom("c1", "")))
          .map(([row, cycle]) => (cycle === undefined ? row : { ...row, cap_cycle: cycle })),
        { maxLength: 4 },
      ),
      fc.array(
        fc.oneof(
          rowArb,
          variant(record).map((row) => ({ ...row, ref: "old" })),
        ),
        { maxLength: 3 },
      ),
      rarely(rebaseValue),
      rarely(rebaseValue),
      optionsArb,
      fc.boolean(),
      hookState,
    )
    .map(([rows, peers, rebase, merge, options, adjudicate, state]): Op => [
      "turn",
      record,
      rows,
      peerSlots(peers),
      rebase ?? null,
      merge ?? null,
      options,
      adjudicate,
      state,
    ]),
);

const record: Row = {
  event: "review-round",
  run_id: "r2",
  repo: "x",
  ref: "main",
  base: A,
  head: B,
  dirty: false,
  result: "findings",
};

function boundaries(): Op[] {
  const hooks = {
    checkout: null,
    context: {},
    implementers: [],
    coverage: true,
    bound: {},
    merge: [C, D],
    target: true,
    coordinates: { base: A, head: B },
    cap: {
      rounds: [],
      decision: {},
      final: {},
      snapshots: [],
      policy: ONCE,
      cycle: { slot: { cycle: "c1" }, final: {} },
      held: null,
    },
  };
  const capped = (fields: Row) => ({ cap: { ...hooks.cap, ...fields } });
  const prior = { ...record, run_id: "r1", head: C, base: D, finding_classes: { security: 1 } };
  const turn = (fields: Partial<Record<string, unknown>>): Op => [
    "turn",
    fields.record ?? record,
    fields.rows ?? [],
    fields.peers ?? [],
    fields.rebase ?? null,
    fields.merge ?? null,
    fields.options ?? {},
    fields.adjudicate ?? false,
    { ...hooks, ...(fields.hooks as Row | undefined) },
  ];
  const clean = { ...record, result: "clean" };
  return [
    turn({ rows: [prior], rebase: C }),
    turn({ rows: [prior, { ...record, scope: "range-diff" }], merge: C }),
    turn({ rows: [prior, record], rebase: C }),
    turn({ rows: [prior], merge: C, options: { chain_automatic_merges: true } }),
    turn({ rows: [prior, { ...prior, run_id: "r3", base: A }], rebase: C }),
    turn({ peers: [["old", "r2", { ...record, ref: "old", head: C }]] }),
    turn({ peers: [["old", "r%32", { ...record, head: "", result: "clean" }]] }),
    turn({
      rows: [{ ...record, finding_classes: { "follow-up": 1 }, resolves: ["r0"] }],
      record: { ...record, head: C, resolves: ["r0", "r1"] },
    }),
    turn({
      rows: [prior, { ...record, resolves: ["r1"] }],
      record: { ...record, resolves: ["r1", "r3"] },
    }),
    turn({
      rows: [prior],
      record: { ...record, resolves: ["r1"] },
      hooks: { implementers: ["r2"] },
    }),
    turn({ rows: [prior], record: { ...record, delta_from: C }, hooks: { coverage: false } }),
    turn({ rows: [{ ...clean }], record: { ...clean, finding_classes: {} } }),
    turn({ record: { ...clean, finding_classes: { security: 1 } } }),
    turn({ record: { ...clean, finding_classes: null } }),
    turn({ rows: [{ ...record, cap_decision: "land" }] }),
    turn({ rows: [{ ...record, cap_decision: "" }], hooks: { coordinates: null } }),
    turn({ rows: [{ ...record, cap_decision: null }], hooks: { coordinates: null } }),
    turn({ rows: [{ ...record, cap_decision: "land" }], hooks: { coordinates: null } }),
    turn({ rows: [{ ...record, cap_decision: "land" }], hooks: { coordinates: { head: B } } }),
    turn({ rows: [{ ...record, cap_decision: "land" }], hooks: { coordinates: { base: A } } }),
    turn({
      rows: [{ ...record, cap_decision: "land" }],
      hooks: { coordinates: { base: A, head: 7 } },
    }),
    turn({ record: { ...record, _candidate: true } }),
    turn({ record: { ...record, _candidate: true }, hooks: { bound: "rebind" } }),
    turn({ rows: [record], record: { ...record, _candidate: 1 } }),
    turn({
      rows: [prior],
      merge: C,
      options: { chain_automatic_merges: true },
      hooks: { merge: "review the full range" },
    }),
    turn({
      record: { ...record, base: undefined },
      merge: `${D}..${C}`,
      options: { chain_automatic_merges: true },
    }),
    turn({ rows: [{ ...record, cap_cycle: "c1" }] }),
    turn({ rows: [{ ...record, cap_cycle: "c1" }], hooks: { target: false } }),
    turn({ options: { post_cap_fix_review: "once" } }),
    turn({ options: { post_cap_fix_review: "once" }, hooks: { target: "gather failed" } }),
    turn({ record: { ...record, delta_from: C, base: undefined } }),
    // An inherited key on the same turn: Python reads `previous.get(key)` as None.
    ...ODD_KEYS.map((key) => {
      const same = { event: "review-round", repo: "x", ref: "main", run_id: "r1" };
      return turn({ rows: [same], record: { ...same, ...own(key, "a") } });
    }),
    turn({ rows: [{ ...prior, ...own("constructor", "a") }], record: { ...prior } }),
    turn({
      rows: [{ ...record, cap_cycle: "c1" }],
      hooks: capped({ snapshots: [{ ref: "main" }] }),
    }),
    turn({ rows: [{ ...record, cap_cycle: "c1" }], hooks: capped({ policy: { on_cap: "stop" } }) }),
    turn({ rows: [{ ...record, cap_cycle: "c1" }], hooks: capped({ policy: "the policy holds" }) }),
    turn({
      rows: [{ ...record, cap_cycle: "c1" }],
      hooks: capped({ policy: { ...ONCE, max_rounds: 0 } }),
    }),
    turn({
      rows: [{ ...record, cap_cycle: "c1" }],
      hooks: capped({ cycle: "the cycle replay refuses" }),
    }),
    turn({
      rows: [{ ...record, cap_cycle: "c1" }],
      hooks: capped({ held: "the final review holds" }),
    }),
    turn({
      rows: [{ ...record, finding_classes: { security: 3 } }],
      record: { ...record, finding_classes: { security: 3 } },
      hooks: capped({ rounds: RISING }),
    }),
    turn({
      rows: [{ ...record, finding_classes: { security: 1 } }],
      record: { ...record, finding_classes: { security: 1 } },
      hooks: capped({ rounds: RISING }),
    }),
  ];
}

void test("one reviewer turn matches the Python oracle on a fresh corpus", () => {
  const ops = [...boundaries(), ...sample(turnArb, 5000, 617_41)].map(json);
  compare(ops, { turn: localTurn }, body, [
    "pass a new reviewer turn ID for the range-diff",
    "pass a new reviewer turn ID for the merge-resolution",
    "pass a distinct full old head SHA or OLD_BASE..OLD_HEAD with --merge-from",
    "pass the earlier reviewed OLD_BASE..OLD_HEAD with --rebase-from",
    "is already recorded for x old at head",
    "is already recorded as r%3",
    "classify it with --run-id",
    "use the original result and evidence for review",
    "; record the new report with <retry#",
    "cannot record --resolves; request an independent review",
    "first with clean-tree evidence on this base",
    "pass --finding-class for a review with findings",
    "pass only follow-up or accepted-risk --finding-class",
    "record the complete final range with <retry#",
    ": pass --head with the full reviewed commit SHA",
    "--head missing: pass --head",
    "target changed; fetch the current target and rerun review-round",
    "gather failed",
    "review the full range",
    '"rebind"',
    '["bindCandidate",',
    '["mergeRequest",',
    '["sameTarget"]',
    '"candidate_sha256":"ffff',
    '["ok",["turn",2,',
    '["fullCoverage",',
    "restore post_cap_fix_review to once and rerun land-check",
    "repair Review-options.max_rounds and retry",
    "the cycle replay refuses",
    "the final review holds",
    '["history"]',
    '["replayCycle",',
    '["validateCycle",',
    '"carb_decision":"redesign-required"',
    '["crash","KeyError"]',
    '["crash","TypeError"]',
  ]);
});

void test("the turn rules take linear work in rows, peers and --resolves values", () => {
  const rows = (n: number): Row[] =>
    Array.from({ length: n }, (_, at) => ({
      ...record,
      run_id: `t${at}`,
      head: C,
      base: `b${at}`,
    }));
  const peers = (n: number): Peer[] =>
    Array.from({ length: n }, (_, at) => [
      `p${at}`,
      `t%2F${at}`,
      { ...record, run_id: `t%2F${at}` },
    ]);
  // Half the rows spell a run plainly, half percent-encoded: n/2 aliases to check against evidence.
  const legacy = (n: number) =>
    peers(n / 2).flatMap(([, , row], at) => [
      [at, row] as const,
      [at, { ...row, run_id: `t/${at}` }] as const,
    ]);
  const runs = (n: number, prefix: string) =>
    Array.from({ length: n }, (_, at) => `${prefix}${at}`);
  const wide = (n: number) =>
    Object.fromEntries(Array.from({ length: n }, (_, at) => [`k${at}`, [at, { at }]]));
  const { hooks } = recorder({ context: {}, implementers: [], coverage: true });
  const turn = (input: Partial<TurnInput>) =>
    reviewTurn({ record, rows: [], peers: [], options: {}, adjudicate: false, ...input }, hooks);
  assertLinear([
    [
      "a rebase over n rows with distinct bases",
      (n) => {
        const many = counted(rows(n));
        return () => turn({ rows: many, rebaseFrom: C });
      },
      50_000,
    ],
    [
      "n legacy peer spellings",
      (n) => {
        const many = counted(peers(n));
        return () => movedReview(many, { ...record, run_id: "t/7" }, () => false);
      },
      25_000,
    ],
    [
      "n legacy rows with evidence",
      (n) => {
        const many = counted(legacy(n));
        return () => historical(many, { evidence: roundEvidence });
      },
      12_500,
    ],
    [
      "n/10 --resolves values over n saved",
      (n) => {
        const saved = counted(runs(n, "t"));
        const explicit = counted(runs(n / 10, "u"));
        return () =>
          turn({
            rows: [{ ...record, resolves: saved }],
            record: { ...record, resolves: explicit },
          });
      },
      200_000,
    ],
    [
      "a same-turn record of n fields",
      (n) => {
        const fields = counted(wide(n));
        return () => turn({ rows: [{ ...record, ...fields }], record: { ...record, ...fields } });
      },
      12_500,
    ],
    [
      "a rebase value of n characters",
      (n) => {
        const value = "a".repeat(n);
        return () => rebaseReviewRange(value, record, [], "--rebase-from");
      },
      8 * 2 ** 20,
    ],
    [
      "equality of n-item lists",
      (n) => {
        const saved = runs(n, "t");
        const copy = counted([...saved]);
        return () => pyEquals(counted(saved), copy);
      },
      200_000,
    ],
  ]);
});
