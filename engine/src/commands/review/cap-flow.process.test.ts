// Differential test for the cap step of a new round against the real validate_new_round: record_patch,
// annotate_round, check_divergence, check_result, require_coordinates and the budget run unchanged;
// the ledger history, the correction cycle, the identity router, git and the cap commands are
// recording stubs. Then a check, by counted work, that the cap step stays linear.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  body,
  capRecorder,
  localRound,
  opArb,
  slot,
  stateArb,
} from "./cap-harness.process.test.ts";
import type { CapState } from "./cap-harness.process.test.ts";
import { validateNewRound } from "./entry.ts";
import type { CapHooks, Row } from "./entry.ts";
import {
  A,
  B,
  C,
  assertLinear,
  compare,
  counted,
  json,
  sample,
} from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";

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
