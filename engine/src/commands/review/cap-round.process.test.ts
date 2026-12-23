// Differential test against the Python oracle for A4a (#617): where `review-round` reaches its cap
// step. Python's harness stubs `decide` (rc 9) and `_inspect_review` (rc 8); the TypeScript round gets a
// `cap` port that answers the same, so both run the same opening, holds and policy before it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { runReviewRound, truthy } from "./entry.ts";
import type { CapTurn, Row } from "./entry.ts";
import { body, roundPorts, temp } from "./round-harness.process.test.ts";
import type { State } from "./round-harness.process.test.ts";
import { A, B, C, compare, python } from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";

const NOW = "2026-12-22T09:30:15+00:00";
const options = {
  allow_authorized_exception: true,
  max_self_passes: 2,
  max_rounds: 3,
  on_cap: "final-review",
  post_cap_fix_review: "never",
};
const STATE: State = {
  warning: null,
  compat: null,
  assets: "",
  assets_error: false,
  target: { skill: null, reviewable: true, policy: { name: "target" } },
  repo: "o-r",
  checkout_repo: "o-r",
  admission: null,
  project_error: null,
  checkout_ref: null,
  rc: 0,
  options: { checkout: options, target: options, none: options },
  turn: {
    n: 1,
    raise: null,
    message: "pass a new reviewer turn ID",
    mutate: {},
    extra: {},
    ci: [[], [], []],
    snapshot: null,
    total: 0,
    rung: null,
    written: true,
    fix_round: false,
    retries: [],
  },
};
const SKILL = { ...STATE, target: { skill: "skill 1.2 needs 1.3", reviewable: true, policy: {} } };

/** What each round handed its cap step, with the state it ran on. */
const handed: (readonly [State, Omit<CapTurn, "a" | "out">])[] = [];

/** `round` with the cap step a port that answers as the harness's `decide` and `_inspect_review` do. */
function capRound(ns: unknown, state: unknown, home: unknown): unknown {
  const [out, calls]: [string[], unknown[][]] = [[], []];
  const a = ns as Row;
  const ports = roundPorts(a, state as State, home as string, out, calls);
  const cap = ({ a: given, out: _held, ...turn }: CapTurn) => {
    handed.push([state as State, turn]);
    return truthy(given.cap) ? (calls.push(["cap"]), 9) : (calls.push(["inspect"]), 8);
  };
  const rc = runReviewRound(a, { ...ports, cap });
  return [rc, out.map((line) => line + "\n").join(""), calls];
}

// `--cap` reaches `decide`, and `--close-and-redesign` without it the inspection's close, after the
// same opening, holds and policy as any round. Without a range or a delta, `--text-only` is the PR text
// review Python runs before both, which still defers.
void test("the cap step runs where Python's decide and close inspection do", () => {
  const start = ["review-round", "--ref", "PR-1", "--run-id", "r1"];
  const cases: (readonly [readonly string[], State])[] = [
    ...[
      ["--cap"],
      ["--close-and-redesign"],
      ["--cap", "--close-and-redesign"],
      ["--close-and-redesign", "--text-only", "--delta-from", C],
      ["--close-and-redesign", "--brief"],
      ["--cap", "--brief"],
      ["--cap", "--text-only", "--delta-from", C],
      ["--cap", "--base", A, "--head", B],
    ].map((flags) => [[...start, ...flags], STATE] as const),
    [[...start, "--result", "clean", "--cap", "--base", A, "--head", B], SKILL],
    [[...start, "--result", "clean", "--close-and-redesign", "--base", A], SKILL],
    [[...start, "--cap"], { ...STATE, compat: "skill 2.0 required", warning: "drift" }],
    [[...start, "--close-and-redesign"], { ...STATE, admission: "hold the ledger" }],
    [[...start, "--cap"], { ...STATE, checkout_ref: "PR-1-checkout", repo: "o-r2" }],
    [
      [...start, "--cap"],
      { ...STATE, project_error: "Review-options.max_rounds: expected an integer" },
    ],
  ];
  const parsed = python(
    body,
    cases.map(([argv]): Op => ["parse", argv]),
  );
  const ops = parsed.map((answer, at): Op => [
    "round",
    (answer as unknown[])[1],
    cases[at]?.[1],
    temp,
  ]);
  assert.ok(ops.every(([, ns]) => ns !== null));
  compare(ops, { round: capRound }, body, [
    '["cap"]]',
    '["inspect"]]',
    "hold review-round; skill 2.0 required",
    "hold review-round; skill 1.2 needs 1.3",
    "action: hold the ledger",
    "Review-options.max_rounds: expected an integer",
  ]);
  // Python hands decide the checkout, the logged repository, the checkout's ref, the ledger, the clock
  // and the round's policy; the harness's stub ignores them, so the port's turn is checked here.
  assert.equal(handed.length, 10);
  for (const [state, turn] of handed) {
    const { root, repo, ref, path, now, assets, options: policy } = turn;
    const ledger = "/assets.yaml.jsonl";
    const where = ["/default", state.repo, state.checkout_ref ?? "PR-1", ledger, NOW];
    assert.deepEqual([root, repo, ref, path, now], where);
    assert.deepEqual([assets.text, policy.max_rounds, policy.max_self_passes], ["", 3, 2]);
  }
});
