// Differential test for the cap step of a new round against the real validate_new_round: record_patch,
// annotate_round, check_divergence, check_result, require_coordinates and the budget run unchanged;
// the ledger history, the correction cycle, the identity router, git and the cap commands are
// recording stubs. Then a check, by counted work, that the cap step stays linear.
import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import { validateNewRound } from "./entry.ts";
import type { CapHooks, Row } from "./entry.ts";
import {
  A,
  B,
  C,
  D,
  assertLinear,
  compare,
  counted,
  json,
  mostly,
  sample,
} from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";

const body = String.raw`
carb = mod("orch_review_carb")
correction = mod("orch_review_correction")
router = mod("orch_identity_shadow_router")
version = mod("orch_gate_version")
G = type(core).__getattr__.__globals__
state = {}

def failed(found):
    if isinstance(found, str):
        raise ValueError(found)
    return copy.deepcopy(found)

def indexed(name, *args):
    note(name, None, *args)
    return f"<{name}#{len(calls) - 1}>"

def unavailable(seen):
    return version.Unavailable(seen["missing"], tuple(seen["endpoints"]), seen["recovery"])

class Observation:
    def __init__(self, core, root, subject, target=None):
        self.v = version

    def load_objects(self, row, prior):
        self.prior = prior

    def current(self, row, witness, tip):
        note("observe", None, row, self.prior)
        seen = state["observed"]
        if "missing" in seen:
            return unavailable(seen)
        target = seen["target"] and types.SimpleNamespace(ref=seen["target"][0], tip=seen["target"][1],
                                                           remote=seen["target"][2])
        return types.SimpleNamespace(target=target, source=types.SimpleNamespace(kind=seen["source"]),
                                     supplied=seen["supplied"])

    def compare(self, prior, new):
        note("compare", None, prior)
        seen = state["compared"]
        return types.SimpleNamespace(kind=seen["kind"], error=seen["error"] and unavailable(seen["error"]))

def patch_id(root, base, head, *, verified=False, evidence=None, files=None):
    note("patchId", None, base, head)
    if state["diff"] is not None:
        evidence["diff"] = state["diff"]
    found = state["patch"]
    return found and (found[0].encode("ascii"), bytes.fromhex(found[1]))

def history(core, path, repo, ref, assets, entries=None, *, snapshots=None):
    note("history", None)
    snapshots.extend(copy.deepcopy(state["snapshots"]))
    return copy.deepcopy(state["rounds"]), copy.deepcopy(state["decision"]), copy.deepcopy(state["final"])

def policy(core, a, root, assets, options, *, target=None):
    note("correctionPolicy", None, options)
    return options if state["policy"] is None else failed(state["policy"])

def observe(core, name, *, active_allow, **kwargs):
    state["active"] = active_allow

def bundle(core, *, reader, path, repo):
    note("unresolvedSlot", None, state.pop("active"))
    slot = types.SimpleNamespace(unresolved=state["unresolved"])
    return types.SimpleNamespace(count_view=types.SimpleNamespace(dedup_slots=[slot]))

def replay(core, a, root, repo, ref, rounds, snapshots, options, *, propose=True):
    note("replayCycle", None, rounds, snapshots, options)
    found = failed(state["cycle"])
    return types.SimpleNamespace(slot=found["slot"], final=found["final"])

def validate(core, a, path, root, assets, options, row, cycle, *, landing=False):
    note("validateCycle", None, row)
    failed(state["held"] or {})

def accept(core, cycle, row, options):
    note("acceptVerdict", None, row)
    row.update(failed(state["accept"]))

def rebase(core, a, row, final, rounds, root):
    note("checkCapRebase", None, row, final)
    row.update(failed(state["rebase"]))

G["_review_patch_id"] = patch_id
G["_review_author_runs"] = lambda *args, **kwargs: note("capRuns", set(state["authors"]))
mod("orch_gate_version_io").VersionObservation = Observation
cap.history = history
cap.cap_action = lambda core, a, ref, repo, options, root: indexed("capAction", ref, repo)
cap.cap_command = lambda core, a, ref, repo, root, *extra: f"<cap {ref} {repo}>"
cap.check_cap_rebase = rebase
cap.selected_review = lambda core, path, aliases, row, final, *rest, **kwargs: note(
    "selectedReview", state["selected"], row, final)
cap.updated_range_action = lambda core, a, root, repo, ref, final, base, head: indexed("updated", final, base, head)
correction.policy = policy
correction.coordinates = lambda core, a, root, repo, ref: (note("prCoordinates", None), failed(state["coords"] or {}))
correction.replay_cycle = replay
correction.validate = validate
correction.accept_verdict = accept
router.observe_decision = observe
router.ensure_bundle = bundle
carb.is_hygiene_delta = lambda core, root, base, head, policy, **kwargs: note("hygiene", state["hygiene"], base, head)
carb._round_policy_dict = lambda core, repo_dir, policy, args: copy.deepcopy(state["round_policy"])

def validate_round(row, options, coordinates, hooks):
    state.clear()
    state.update(hooks)
    del calls[:]
    args = types.SimpleNamespace(repo_dir="/repo", _review_target=None,
                                 _coordinates=types.SimpleNamespace(base=coordinates.get("base"), head=coordinates.get("head")))
    try:
        rounds, decision, final = cap.validate_new_round(core, "/ledger", row, None, args, "/repo", retry, set(), {}, options)
    except ValueError as exc:
        return ["invalid", str(exc), list(calls)]
    return ["cap", row, rounds, decision, final, list(calls)]

OPS = {"round": validate_round}
`;

interface CapState {
  readonly rounds: Row[];
  readonly decision: Row;
  readonly final: Row;
  readonly snapshots: Row[];
  readonly policy: Row | string | null;
  readonly unresolved: boolean;
  readonly coords: string | null;
  readonly cycle: { slot: Row; final: Row } | string;
  readonly held: string | null;
  readonly accept: Row | string;
  readonly rebase: Row | string;
  readonly selected: boolean;
  readonly authors: string[];
  readonly hygiene: boolean;
  readonly round_policy: Row;
  readonly patch: [string, string] | null;
  readonly diff: string | null;
  readonly observed: Row;
  readonly compared: { kind: string; error: Row | null };
}

/** Hooks that answer from `state` and record each call as the Python stubs do. */
function capRecorder(state: CapState): { calls: unknown[][]; hooks: CapHooks } {
  const calls: unknown[][] = [];
  const note = (call: unknown[]) => calls.push(json(call)) - 1;
  const retry = (row: Row, runs: readonly string[]) => `<retry#${note(["retry", row, runs])}>`;
  const answer = <T>(found: T): T => json(found);
  const hooks: CapHooks = {
    retry,
    capCommand: (ref, repo) => `<cap ${String(ref)} ${String(repo)}>`,
    patch: {
      patchId: (base, head) => (
        note(["patchId", base, head]),
        {
          ...(state.patch ? { patch: state.patch } : {}),
          ...(state.diff === null ? {} : { diff: state.diff }),
        }
      ),
      observe: (row, prior) => {
        note(["observe", row, prior]);
        const seen = state.observed;
        if ("missing" in seen) return seen as never;
        const { target, ...facts } = seen;
        return (Array.isArray(target) ? { ...facts, target } : facts) as never;
      },
      compare: (prior) => (
        note(["compare", prior]),
        {
          kind: state.compared.kind,
          ...(state.compared.error ? { error: state.compared.error as never } : {}),
        }
      ),
      retry,
    },
    hygieneDelta: (base, head) => (note(["hygiene", base, head]), state.hygiene),
    roundPolicy: () => answer(state.round_policy),
    history: () => (
      note(["history"]),
      {
        rounds: answer(state.rounds),
        decision: answer(state.decision),
        final: answer(state.final),
        snapshots: answer(state.snapshots),
      }
    ),
    correctionPolicy: (options) => (
      note(["correctionPolicy", options]),
      state.policy === null ? options : answer(state.policy)
    ),
    unresolvedSlot: (active) => (note(["unresolvedSlot", active]), state.unresolved),
    prCoordinates: () => (note(["prCoordinates"]), state.coords ?? undefined),
    capAction: (ref, repo) => `<capAction#${note(["capAction", ref, repo])}>`,
    replayCycle: (seen, options) => (
      note(["replayCycle", seen.rounds, seen.snapshots, options]),
      answer(state.cycle)
    ),
    validateCycle: (row) => (note(["validateCycle", row]), state.held ?? undefined),
    acceptVerdict: (_cycle, row) => (note(["acceptVerdict", row]), answer(state.accept)),
    checkCapRebase: (row, final) => (note(["checkCapRebase", row, final]), answer(state.rebase)),
    selectedReview: (row, final) => (note(["selectedReview", row, final]), state.selected),
    updatedRangeAction: (final, base, head) => `<updated#${note(["updated", final, base, head])}>`,
    capRuns: () => (note(["capRuns"]), new Set(state.authors)),
  };
  return { calls, hooks };
}

function localRound(...args: unknown[]): unknown {
  const [row, options, coordinates, state] = args as [Row, Row, Row, CapState];
  const { calls, hooks } = capRecorder(state);
  const step = validateNewRound(row, options, coordinates, hooks);
  return step.kind === "invalid"
    ? ["invalid", step.message, calls]
    : ["cap", step.row, step.seen.rounds, step.seen.decision, step.seen.final, calls];
}

const classes = fc.constantFrom(
  null,
  {},
  { security: 1 },
  { "follow-up": 1 },
  { hang: 2 },
  { other: 1 },
);
const roundArb = fc.record(
  {
    run_id: fc.constantFrom("r1", "r2", "r3", "f1", "r9"),
    ref: fc.constantFrom("main", "main", "old"),
    result: fc.constantFrom("findings", "findings", "clean", "regression"),
    charge_v1: fc.constantFrom(1, 1, 0),
    patch_id: fc.constantFrom("sha1:ab", "sha1:cd", undefined),
    base: fc.constantFrom(A, D),
    head: fc.constantFrom(B, C),
    finding_classes: classes,
    cap_decision: mostly<unknown>(undefined, "land", "close-and-redesign"),
    lineage_depth: mostly<unknown>(undefined, 1, 2),
    _transferred: mostly<unknown>(undefined, "moved"),
    budget_key: mostly<unknown>(undefined, `range:${A}..${B}`),
  },
  { requiredKeys: ["run_id", "ref", "result", "charge_v1", "base", "head"] },
);
const decisionArb = mostly<Row>(
  {},
  { decision: "final-review", worker_run: "r9", base: A, head: B, ref: "main" },
  { decision: "final-review", worker_run: "r9", base: A, head: B, cap_v1: true },
  { decision: "final-review", worker_run: "r1", base: A, head: B },
  { decision: "final-review", worker_run: "f1", base: C, head: C },
  { decision: "close-and-redesign", worker_run: "r9", base: A, head: B },
  { worker_run: "r9" },
);
const finalArb = mostly<Row>({}, { run_id: "f1", cap_decision: "land", base: C, head: C });
const optionsArb = fc.record({
  max_rounds: mostly<unknown>(3, 1, 2, 4, 0),
  on_cap: mostly("final-review", "ask"),
  post_cap_fix_review: mostly("never", "once"),
  round_counting: mostly("patch", "review"),
});
const rowArb = fc.record(
  {
    event: fc.constant("review-round"),
    run_id: mostly("r9", "r%39", "f1"),
    repo: fc.constant("x"),
    ref: fc.constant("main"),
    base: mostly(A, C, ""),
    head: mostly(B, C, ""),
    dirty: mostly<unknown>(false, true, null),
    result: fc.constantFrom("findings", "clean", "clean", "regression", "design-gap"),
    finding_classes: classes,
    role: mostly<unknown>("reviewer", "implementer", undefined),
    provider: fc.constant("p"),
    model: fc.constant("m"),
    effort: mostly("high", ""),
    delta_from: mostly<unknown>(undefined, C),
    scope: mostly<unknown>(undefined, "range-diff"),
    resolves: mostly<unknown>(undefined, ["r1"]),
    lineage_depth: mostly<unknown>(undefined, 2),
  },
  { requiredKeys: ["event", "run_id", "repo", "ref", "base", "head", "dirty", "result"] },
);
const unavailable = { missing: "objects", endpoints: [A], recovery: "fetch them" };
const slot = {
  decision: "final-review",
  worker_run: "r9",
  base: A,
  head: B,
  cycle: "c1",
  selection: "s1",
};
const stateArb = fc.record({
  rounds: fc.array(roundArb, { maxLength: 5 }),
  decision: decisionArb,
  final: finalArb,
  snapshots: mostly<Row[]>([], [{ event: "review-cap" }]),
  policy: mostly<Row | string | null>(null, "skill version hold", { max_rounds: 0 }),
  unresolved: mostly(false, true),
  coords: mostly<string | null>(null, "recover the full PR range"),
  cycle: mostly<CapState["cycle"]>(
    { slot, final: {} },
    { slot: { ...slot, selection: undefined }, final: {} },
    { slot: { decision: "final-review", worker_run: "r9", base: A, head: B }, final: {} },
    { slot, final: { run_id: "f1", cap_decision: "land", base: C, head: C } },
    "replay refused",
  ),
  held: mostly<string | null>(null, "hold required verification"),
  accept: mostly<Row | string>(
    {},
    { carb_state: "bound" },
    { cap_decision: "close-and-redesign" },
    "restore the final review binding",
  ),
  rebase: mostly<Row | string>(
    { full_rebase: true, cap_decision: "land" },
    "review findings require redesign",
  ),
  selected: mostly(true, false),
  authors: mostly<string[]>([], ["r9"], ["f1"]),
  hygiene: mostly(false, true),
  round_policy: mostly<Row>({}, { "Review-options": { hygiene_paths: ["docs/"] } }),
  patch: mostly<[string, string] | null>(["sha1", "ab"], null, ["sha256", "cd"]),
  diff: mostly<string | null>(null, "diff --git"),
  observed: mostly<Row>(
    { source: "checkout", supplied: A, target: null },
    { source: "snapshot", supplied: C, target: ["main", C, "origin"] },
    unavailable,
  ),
  compared: mostly(
    { kind: "patch-changed", error: null },
    { kind: "same-patch", error: null },
    { kind: "patch-changed", error: unavailable },
  ),
});
const coordinatesArb = mostly<Row>(
  { base: A, head: B },
  { base: "", head: B },
  { base: A, head: "HEAD" },
  { base: A, head: null },
  { base: null, head: B.toUpperCase() },
);
const opArb = fc
  .tuple(rowArb, optionsArb, coordinatesArb, stateArb)
  .map(([row, options, coordinates, state]): Op => ["round", row, options, coordinates, state]);

/** Final reviews of the pinned range that reach each check_result outcome. */
function boundaries(): Op[] {
  const state: CapState = {
    rounds: [],
    decision: { decision: "final-review", worker_run: "r9", base: A, head: B },
    final: {},
    snapshots: [],
    policy: null,
    unresolved: false,
    coords: null,
    cycle: { slot, final: {} },
    held: null,
    accept: {},
    rebase: { full_rebase: true, cap_decision: "land" },
    selected: true,
    authors: [],
    hygiene: false,
    round_policy: {},
    patch: ["sha1", "ab"],
    diff: null,
    observed: { source: "checkout", supplied: A, target: null },
    compared: { kind: "patch-changed", error: null },
  };
  const pinned = {
    event: "review-round",
    run_id: "r9",
    repo: "x",
    ref: "main",
    base: A,
    head: B,
    dirty: false,
    role: "reviewer",
    provider: "p",
    model: "m",
    effort: "high",
  };
  const options = { max_rounds: 3, on_cap: "final-review", post_cap_fix_review: "never" };
  const once = { ...options, post_cap_fix_review: "once" };
  const round = (row: Row, overrides: Partial<CapState> = {}, given: Row = options): Op => [
    "round",
    row,
    given,
    { base: A, head: B },
    { ...state, ...overrides },
  ];
  const clean = { ...pinned, result: "clean" };
  return [
    round({ ...pinned, result: "findings", finding_classes: null }),
    round({ ...pinned, result: "findings", finding_classes: { "follow-up": 1 } }),
    round({ ...pinned, result: "clean" }),
    round({ ...pinned, result: "regression" }),
    round({ ...pinned, result: "clean", effort: "" }),
    round({ ...pinned, result: "clean" }, { authors: ["r9"] }),
    round(clean, { accept: "restore the final review binding" }, once),
    round(clean, { accept: { carb_state: "bound" } }, once),
    round(clean, { held: "hold required verification" }, once),
    round(clean, { cycle: "replay refused" }, once),
    round(
      clean,
      { cycle: { slot, final: { run_id: "f1", cap_decision: "land", base: A, head: B } } },
      once,
    ),
  ];
}

void test("the cap step of a new round matches the Python oracle on a fresh corpus", () => {
  const ops = [...boundaries(), ...sample(opArb, 4000, 617_51)].map(json);
  compare(ops, { round: localRound }, body, [
    "repair Review-options.max_rounds and retry",
    "skill version hold",
    "recover the full PR range",
    "<capAction#",
    "record the complete final range with <retry#",
    ": pass --head with the full reviewed commit SHA",
    "--head missing",
    "run <cap main x>",
    "record a clean-tree full review of the pinned range",
    "record the pinned reviewer identity and evidence",
    "classify the final review findings",
    "restore post_cap_fix_review to once",
    "replay refused",
    "hold required verification",
    "restore the final review binding",
    "review findings require redesign",
    "<updated#",
    "and record the independent reviewer run",
    "missing objects for",
    '"cap_decision":"close-and-redesign"',
    '"cap_decision":"land"',
    '"hygiene_delta":true',
    '"preserved_from"',
    '"carb_decision"',
    '"lineage_depth"',
    '"full_rebase":true',
    '"cap_cycle":"c1"',
  ]);
});

void test("the cap step takes linear work in rounds", () => {
  const rounds = (n: number): Row[] =>
    Array.from({ length: n }, (_, at) => ({
      run_id: `r${at}`,
      ref: "main",
      result: "findings",
      charge_v1: 0,
      patch_id: `sha1:${at.toString(16)}`,
      base: A,
      head: B,
      finding_classes: { security: 1 + (at % 3) },
    }));
  const row: Row = {
    event: "review-round",
    run_id: "r-new",
    repo: "x",
    ref: "main",
    base: A,
    head: C,
    dirty: false,
    result: "findings",
    finding_classes: { security: 2 },
    resolves: ["r1"],
  };
  const options = {
    max_rounds: 3,
    on_cap: "final-review",
    post_cap_fix_review: "never",
    round_counting: "patch",
  };
  assertLinear([
    [
      "a new round over n uncharged rounds",
      (n) => {
        const state = sample(stateArb, 1, 1)[0] as CapState;
        const many = counted(rounds(n));
        const { hooks } = capRecorder({
          ...state,
          rounds: [],
          decision: {},
          final: {},
          policy: null,
          unresolved: false,
        });
        const fast: CapHooks = {
          ...hooks,
          history: () => ({ rounds: many, decision: {}, final: {}, snapshots: [] }),
        };
        return () => {
          // n fresh patches spend the budget, so the round is refused at the cap through recordedRef.
          const step = validateNewRound(row, options, { base: A, head: C }, fast);
          assert.ok(step.kind === "invalid" && step.message.startsWith("<capAction#"));
        };
      },
      100_000,
    ],
  ]);
});
