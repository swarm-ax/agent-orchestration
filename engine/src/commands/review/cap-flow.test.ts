// Literal cases for the cap step of a reviewer turn (cases.md B4e detail: CO1-CO2, PS1-PS3, VN1-VN14).
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CORRECTION_DISABLED,
  capStep,
  correctionEnabled,
  recordedRef,
  requireCoordinates,
  validateNewRound,
} from "./entry.ts";
import type { CapHistory, CapHooks, Row } from "./entry.ts";

const sha = (char: string) => char.repeat(40);
const [A, B, C] = [sha("a"), sha("b"), sha("c")];
const options: Row = {
  max_rounds: 3,
  on_cap: "final-review",
  post_cap_fix_review: "never",
  round_counting: "patch",
};
const once = { ...options, post_cap_fix_review: "once" };
const row: Row = {
  event: "review-round",
  run_id: "r9",
  repo: "x",
  ref: "main",
  base: A,
  head: B,
  dirty: true,
  result: "findings",
  finding_classes: null,
};
const round = (run: string): Row => ({
  run_id: run,
  ref: "main",
  charge_v1: 1,
  result: "findings",
});
const history = (overrides: Partial<CapHistory> = {}): CapHistory => ({
  rounds: [],
  decision: {},
  final: {},
  snapshots: [],
  ...overrides,
});
const coordinates = { base: A, head: B };

function setup(overrides: Partial<CapHooks> = {}, seen: Partial<CapHistory> = {}) {
  const calls: unknown[][] = [];
  const note = (call: unknown[]) => calls.push(JSON.parse(JSON.stringify(call)) as unknown[]) - 1;
  const hooks: CapHooks = {
    retry: (shown, runs) => `<retry#${note(["retry", shown, runs])}>`,
    capCommand: (ref, repo) => `<cap ${String(ref)} ${String(repo)}>`,
    patch: {
      patchId: () => ({ patch: ["sha1", "ab"] }),
      observe: (shown) => ({ source: "checkout", supplied: shown.base }),
      compare: () => ({ kind: "patch-changed" }),
      retry: (shown, runs) => `<retry#${note(["retry", shown, runs])}>`,
    },
    hygieneDelta: () => (note(["hygiene"]), false),
    roundPolicy: () => ({}),
    history: () => (note(["history"]), history(seen)),
    correctionPolicy: (given) => (note(["correctionPolicy", given]), given),
    unresolvedSlot: () => (note(["unresolvedSlot"]), false),
    prCoordinates: () => (note(["prCoordinates"]), undefined),
    capAction: (ref, repo) => `<capAction#${note(["capAction", ref, repo])}>`,
    replayCycle: () => (note(["replayCycle"]), { slot: { decision: "final-review" }, final: {} }),
    validateCycle: (shown) => (note(["validateCycle", shown]), undefined),
    acceptVerdict: (_cycle, shown) => (note(["acceptVerdict", shown]), {}),
    checkCapRebase: (shown, final) => (note(["checkCapRebase", shown, final]), {}),
    selectedReview: (shown, final) => (note(["selectedReview", shown, final]), true),
    updatedRangeAction: (final, base, head) => `<updated#${note(["updated", final, base, head])}>`,
    capRuns: () => (note(["capRuns"]), new Set<string>()),
  };
  // An override records its name, as the default it replaces does.
  for (const [name, hook] of Object.entries(overrides) as [
    string,
    (...args: unknown[]) => unknown,
  ][])
    Object.assign(hooks, { [name]: (...args: unknown[]) => (note([name]), hook(...args)) });
  return { calls, hooks };
}

const names = (calls: unknown[][]) => calls.map(([name]) => name);
const message = (step: ReturnType<typeof validateNewRound>) =>
  step.kind === "invalid" ? step.message : undefined;

void test("the correction switch and the recorded ref (enabled, recorded_ref)", () => {
  assert.equal(correctionEnabled(once), true);
  assert.equal(correctionEnabled(options), false);
  assert.equal(correctionEnabled({ ...once, on_cap: "ask" }), false);
  assert.equal(recordedRef([round("r1")], {}, "fallback"), "main");
  assert.equal(
    recordedRef([{ ...round("r1"), _transferred: "moved" }], { ref: "d" }, "f"),
    "moved",
  );
  assert.equal(recordedRef([round("r1")], { ref: "decided" }, "f"), "decided");
  assert.equal(recordedRef([], {}, "fallback"), "fallback");
  assert.throws(() => recordedRef([{ run_id: "r1" }], {}, "fallback"), TypeError);
});

void test("the final range needs a full head SHA and a base (CO1, CO2)", () => {
  const retry = (_row: Row, runs: readonly string[]) => `<retry ${runs.join(" ")}>`;
  assert.equal(requireCoordinates({ base: A, head: B.toUpperCase() }, row, retry), undefined);
  assert.equal(
    requireCoordinates({ base: A, head: "HEAD" }, row, retry),
    "--head 'HEAD': pass --head with the full reviewed commit SHA and rerun review-round",
  );
  assert.equal(
    requireCoordinates({ base: "", head: B }, row, retry),
    "record the complete final range with <retry >",
  );
  assert.throws(() => requireCoordinates(undefined, row, retry), TypeError);
});

void test("an ordinary round under the cap annotates and returns (VN1-VN4, VN6, VN9)", () => {
  const { calls, hooks } = setup();
  const step = validateNewRound(row, options, coordinates, hooks);
  assert.deepEqual(step, { kind: "cap", row, seen: history() });
  assert.deepEqual(names(calls), ["history", "correctionPolicy", "unresolvedSlot"]);
  const clean = { ...row, dirty: false };
  const patched = validateNewRound(clean, options, coordinates, setup().hooks);
  assert.equal(patched.kind === "cap" && patched.row.patch_id, "sha1:ab");
  assert.equal(patched.kind === "cap" && patched.row.charge_v1, 1);
  // The corrected policy, not the given one, drives the budget.
  const corrected = setup({ correctionPolicy: () => ({ ...options, max_rounds: 0 }) });
  assert.equal(
    message(validateNewRound(row, options, coordinates, corrected.hooks)),
    "repair Review-options.max_rounds and retry",
  );
  const refused = setup({ correctionPolicy: () => "skill version hold" });
  assert.equal(
    message(validateNewRound(row, options, coordinates, refused.hooks)),
    "skill version hold",
  );
});

void test("an unresolved identity slot hides the earlier rounds (VN4)", () => {
  const earlier = [{ ...round("r1"), patch_id: "sha1:ab", base: A, head: C }];
  const clean = { ...row, dirty: false };
  const same = (overrides: Partial<CapHooks>) => {
    const { hooks } = setup(overrides, { rounds: earlier });
    return { ...hooks, patch: { ...hooks.patch, compare: () => ({ kind: "same-patch" }) } };
  };
  const kept = validateNewRound(clean, options, coordinates, same({}));
  assert.equal(kept.kind === "cap" && kept.row.preserved_from, "sha1:ab");
  const hidden = validateNewRound(
    clean,
    options,
    coordinates,
    same({ unresolvedSlot: () => true }),
  );
  assert.equal(hidden.kind === "cap" && hidden.row.preserved_from, undefined);
  assert.equal(hidden.kind === "cap" && hidden.seen.rounds, earlier);
});

void test("the round before the cap rereads the PR coordinates (VN5)", () => {
  const rounds = [round("r1"), round("r2")];
  const asked = setup({ prCoordinates: () => "recover the full PR range" }, { rounds });
  assert.equal(
    message(validateNewRound(row, once, coordinates, asked.hooks)),
    "recover the full PR range",
  );
  for (const [given, seen] of [
    [options, { rounds }],
    [once, { rounds: [round("r1")] }],
    [once, { rounds, decision: { decision: "final-review" } }],
  ] as const) {
    const quiet = setup({}, seen);
    validateNewRound(row, given, coordinates, quiet.hooks);
    assert.equal(names(quiet.calls).includes("prCoordinates"), false, JSON.stringify(seen));
  }
});

void test("at the cap only a hygiene delta records; anything else gets the cap action (VN7, VN8)", () => {
  const rounds = [round("r1"), round("r2"), round("r3")];
  const capped = setup({}, { rounds });
  assert.equal(message(validateNewRound(row, options, coordinates, capped.hooks)), "<capAction#3>");
  assert.deepEqual(capped.calls.at(-1), ["capAction", "main", "x"]);
  const hygiene = { ...row, dirty: false };
  const delta = setup(
    {
      hygieneDelta: () => true,
      roundPolicy: () => ({ "Review-options": { hygiene_paths: ["docs/"] } }),
    },
    { rounds },
  );
  const step = validateNewRound(hygiene, options, coordinates, delta.hooks);
  assert.ok(step.kind === "cap");
  assert.deepEqual(
    [step.row.hygiene_delta, step.row.charge_v1, step.row.patch_id],
    [true, 0, "sha1:ab"],
  );
});

void test("a decided cap needs the final range, then the final review (VN10, VN13)", () => {
  const decision = { decision: "final-review", worker_run: "r9", base: A, head: B };
  const pinned = {
    ...row,
    dirty: false,
    role: "reviewer",
    provider: "p",
    model: "m",
    effort: "high",
  };
  const regression = { ...pinned, result: "regression" };
  const step = validateNewRound(regression, options, coordinates, setup({}, { decision }).hooks);
  assert.equal(step.kind === "cap" && step.row.cap_decision, "close-and-redesign");
  const clean = { ...pinned, result: "clean" };
  const landed = validateNewRound(clean, options, coordinates, setup({}, { decision }).hooks);
  assert.equal(landed.kind === "cap" && landed.row.cap_decision, "land");
  const partial = setup({}, { decision });
  assert.equal(
    message(validateNewRound(clean, options, { head: B }, partial.hooks)),
    "record the complete final range with <retry#3>",
  );
  const other = validateNewRound(
    clean,
    options,
    coordinates,
    setup({}, { decision: { ...decision, worker_run: "r1" } }).hooks,
  );
  assert.equal(message(other), "run <cap main x>");
});

void test("a correction cycle replays the cap and binds the final review (VN11, VN13)", () => {
  const decision = { decision: "final-review", worker_run: "r9", base: A, head: B, cap_v1: true };
  const pinned = {
    ...row,
    dirty: false,
    role: "reviewer",
    provider: "p",
    model: "m",
    effort: "high",
    result: "clean",
  };
  assert.equal(
    message(validateNewRound(pinned, options, coordinates, setup({}, { decision }).hooks)),
    CORRECTION_DISABLED,
  );
  const slot = { ...decision, cycle: "c1", selection: "s1" };
  const replay = setup(
    { replayCycle: () => ({ slot, final: {} }), acceptVerdict: () => ({ carb_state: "bound" }) },
    { decision },
  );
  const step = validateNewRound(pinned, once, coordinates, replay.hooks);
  assert.ok(step.kind === "cap");
  assert.deepEqual(
    [step.row.cap_decision, step.row.carb_state, step.row.cap_cycle, step.row.cap_selection],
    ["land", "bound", "c1", "s1"],
  );
  assert.equal(step.seen.decision, slot);
  assert.deepEqual(names(replay.calls).slice(-4), [
    "replayCycle",
    "validateCycle",
    "acceptVerdict",
    "capRuns",
  ]);
  const bare = { ...slot };
  delete (bare as Record<string, unknown>).selection;
  const noSelection = setup({ replayCycle: () => ({ slot: bare, final: {} }) }, { decision });
  const unbound = validateNewRound(pinned, once, coordinates, noSelection.hooks);
  assert.equal(unbound.kind === "cap" && unbound.row.cap_selection, null);
  const invalid = setup({ validateCycle: () => "hold required verification" }, { decision });
  assert.equal(
    message(validateNewRound(pinned, once, coordinates, invalid.hooks)),
    "hold required verification",
  );
  const refused = setup(
    {
      replayCycle: () => ({ slot, final: {} }),
      acceptVerdict: () => "restore the final review binding",
    },
    { decision },
  );
  assert.equal(
    message(validateNewRound(pinned, once, coordinates, refused.hooks)),
    "restore the final review binding",
  );
  const missing = setup({ replayCycle: () => ({ slot: decision, final: {} }) }, { decision });
  assert.throws(() => validateNewRound(pinned, once, coordinates, missing.hooks), TypeError);
});

void test("a landed cap accepts only a selected rebased review (VN12)", () => {
  const final = { run_id: "f1", cap_decision: "land", base: C, head: C };
  const decision = { decision: "final-review", worker_run: "f1", base: C, head: C };
  const rebased = setup(
    { checkCapRebase: () => ({ full_rebase: true, cap_decision: "land" }) },
    { decision, final },
  );
  const step = validateNewRound(row, options, coordinates, rebased.hooks);
  assert.equal(step.kind === "cap" && step.row.full_rebase, true);
  assert.deepEqual(names(rebased.calls).slice(-3), ["checkCapRebase", "selectedReview", "capRuns"]);
  const unselected = setup({ selectedReview: () => false }, { decision, final });
  assert.equal(
    message(validateNewRound(row, options, coordinates, unselected.hooks)),
    "<updated#5>",
  );
  assert.deepEqual(unselected.calls.at(-1), ["updated", final, A, B]);
  const held = setup(
    { checkCapRebase: () => "review findings require redesign" },
    { decision, final },
  );
  assert.equal(
    message(validateNewRound(row, options, coordinates, held.hooks)),
    "review findings require redesign",
  );
});

void test("an implementer or orchestrator run cannot record the cap review (VN14)", () => {
  const final = { run_id: "f1", cap_decision: "land" };
  const decision = { decision: "final-review", worker_run: "f1" };
  const author = setup({ capRuns: () => new Set(["r9"]) }, { decision, final });
  assert.equal(
    message(validateNewRound(row, options, coordinates, author.hooks)),
    "run <cap main x> and record the independent reviewer run",
  );
  // Python compares run keys here, so a percent spelling is another run.
  const spelled = setup({ capRuns: () => new Set(["r9"]) }, { decision, final });
  assert.equal(
    validateNewRound({ ...row, run_id: "r%39" }, options, coordinates, spelled.hooks).kind,
    "cap",
  );
});

void test("a repeated turn replays the correction cycle or checks divergence (PS1-PS3)", () => {
  const fresh = setup();
  assert.equal(capStep({}, row, options, coordinates, fresh.hooks).kind, "cap");
  assert.deepEqual(names(fresh.calls), ["history", "correctionPolicy", "unresolvedSlot"]);
  const repeated = setup();
  const again = capStep(row, row, options, coordinates, repeated.hooks);
  assert.deepEqual(again, { kind: "cap", row, seen: history() });
  assert.deepEqual(names(repeated.calls), ["history"]);
  const cycled = { ...row, cap_cycle: "c1" };
  const disabled = setup();
  assert.equal(
    message(capStep(cycled, row, options, coordinates, disabled.hooks)),
    CORRECTION_DISABLED,
  );
  const replayed = setup({ correctionPolicy: () => once });
  assert.equal(capStep(cycled, row, options, coordinates, replayed.hooks).kind, "cap");
  assert.deepEqual(names(replayed.calls), [
    "history",
    "correctionPolicy",
    "replayCycle",
    "validateCycle",
  ]);
  const zero = setup({ correctionPolicy: () => ({ ...once, max_rounds: 0 }) });
  assert.equal(
    message(capStep(cycled, row, options, coordinates, zero.hooks)),
    "repair Review-options.max_rounds and retry",
  );
  const held = setup({ correctionPolicy: () => once, validateCycle: () => "hold" });
  assert.equal(message(capStep(cycled, row, options, coordinates, held.hooks)), "hold");
});
