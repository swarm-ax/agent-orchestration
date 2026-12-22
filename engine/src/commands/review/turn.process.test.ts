// Differential test for one reviewer turn against the real _record_review: its I/O steps are stubbed,
// it stops at validate_review_evidence, and each later slice is a sentinel the port answers with
// Defer. Then linear-work checks for the turn rules, by counted work.
import { test } from "node:test";

import fc from "fast-check";

import {
  historical,
  movedReview,
  pyEquals,
  rebaseReviewRange,
  reviewTurn,
  roundEvidence,
} from "./entry.ts";
import type { Peer, Row, TurnInput } from "./entry.ts";
import { Defer } from "./report-text.ts";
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

class Boundary(Exception):
    pass

class Reached(Exception):
    pass

def boundary(name):
    def stop(*args, **kwargs):
        raise Boundary(name)
    return stop

def rows_stub(core, path, repo, ref, *, peers, **kwargs):
    for slot, run, row in state["peers"]:
        peers[(slot, run)] = row
    return state["rows"]

def evidence_stub(core, effective, n, rows, explicit, repo_dir, catalog, options, path, names, aliases, runs, *rest):
    seen.update(effective=copy.deepcopy(effective), n=n, implementers=sorted(runs))

def inputs_stub(core, path, record, effective, *rest):
    seen["resolves"] = effective.get("resolves")
    raise Reached()

rounds._review_rows = rows_stub
rounds._review_commit = lambda core, root, revision: note("checkoutHead", state["checkout"])
rounds._review_history_context = lambda *args: note("historyContext", dict(state["context"]))
rounds._review_author_runs = lambda *args, **kwargs: note("implementerRuns", set(state["implementers"]))
rounds._merge_request = boundary("merge")
rounds._report_inputs = inputs_stub
core._review_deltas._has_full_coverage = lambda reviews, base, delta: note(
    "fullCoverage", state["coverage"], [row for _, row in reviews], base, delta)
core._repo_identity.checkout_identity = lambda *args, **kwargs: set()
core._repo_identity.ref_rows = lambda *args, **kwargs: None
cap.refresh_locked_scope = lambda core: False
cap.validate_new_round = lambda *args: ([], None, None)
cap.history = lambda *args, **kwargs: ([], None, None)
mod("orch_review_carb").check_divergence = lambda *args: None
mod("orch_review_adjudicate").prepare_adjudications = lambda *args: []
mod("orch_review_receipts").validate_review_evidence = evidence_stub
mod("orch_review_manifest").attach_manifest = lambda *args: None
mod("orch_review_identity_reporting")._record_review_ci = lambda *args: ([], [])
mod("orch_cap_update").require_coordinates = boundary("coordinates")
mod("orch_review_candidate").bind_staged = boundary("candidate")
mod("orch_gate_target").gather = boundary("target")

def turn(record, rows, peers, rebase, merge, options, adjudicate, hooks):
    state.update(rows=rows, peers=peers, **hooks)
    del calls[:]
    seen.clear()
    args = types.SimpleNamespace(adjudicate=adjudicate)
    try:
        rounds._record_review(core, ledger, record, datetime.datetime(2026, 1, 1), 0, {}, tmp, rebase_from=rebase,
                              merge_from=merge, catalog=None, assets=None, options=options, command_args=args, retry=retry)
    except Boundary as exc:
        return ["defer", str(exc), list(calls)]
    except Reached:
        return ["turn", seen["n"], seen["implementers"], seen["effective"], seen["resolves"], record, list(calls)]
    except ValueError as exc:
        return ["invalid", str(exc), list(calls)]
    return ["returned"]

OPS = {"turn": turn}
`;

const SENTINELS = ["coordinates", "candidate", "merge", "target"];

function localTurn(...args: unknown[]): unknown {
  const [record, rows, peers, rebaseFrom, mergeFrom, options, adjudicate, state] = args;
  const { calls, hooks } = recorder(state as Row);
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
  };
  try {
    const answer = reviewTurn(input, hooks);
    if (answer.kind === "invalid") return ["invalid", answer.message, calls];
    // Python then records `[*saved, *added]` for --resolves; the oracle reads it there.
    const explicit = (answer.record.resolves ?? []) as unknown[];
    const resolves =
      explicit.length > 0
        ? [...answer.saved, ...answer.added]
        : (answer.effective.resolves ?? null);
    const runs = Array.from(answer.implementers).sort();
    return ["turn", answer.n, runs, answer.effective, resolves, answer.record, calls];
  } catch (error) {
    if (error instanceof Defer && SENTINELS.includes(error.message))
      return ["defer", error.message, calls];
    throw error;
  }
}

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
      fc.array(fc.oneof(rowArb, variant(record)), { maxLength: 4 }),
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
  const hooks = { checkout: null, context: {}, implementers: [], coverage: true };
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
    turn({ record: { ...record, _candidate: true } }),
    turn({ rows: [{ ...record, cap_cycle: "c1" }] }),
    turn({ options: { post_cap_fix_review: "once" } }),
    turn({ record: { ...record, delta_from: C, base: undefined } }),
    // An inherited key on the same turn: Python reads `previous.get(key)` as None.
    ...ODD_KEYS.map((key) => {
      const same = { event: "review-round", repo: "x", ref: "main", run_id: "r1" };
      return turn({ rows: [same], record: { ...same, ...own(key, "a") } });
    }),
    turn({ rows: [{ ...prior, ...own("constructor", "a") }], record: { ...prior } }),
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
    '["defer","coordinates"',
    '["defer","candidate"',
    '["defer","merge"',
    '["defer","target"',
    '["ok",["turn",2,',
    '["fullCoverage",',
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
      100_000,
    ],
    [
      "n legacy peer spellings",
      (n) => {
        const many = counted(peers(n));
        return () => movedReview(many, { ...record, run_id: "t/7" }, () => false);
      },
      50_000,
    ],
    [
      "n legacy rows with evidence",
      (n) => {
        const many = counted(legacy(n));
        return () => historical(many, { evidence: roundEvidence });
      },
      50_000,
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
      25_000,
    ],
    [
      "a rebase value of n characters",
      (n) => {
        const value = "a".repeat(n);
        return () => rebaseReviewRange(value, record, [], "--rebase-from");
      },
      32 * 2 ** 20,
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
