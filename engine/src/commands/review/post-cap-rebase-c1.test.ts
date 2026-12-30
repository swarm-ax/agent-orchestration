// Unit tests for C1 precedence in projectCapHistory and validateNewRound (#2969).
import assert from "node:assert/strict";
import { test } from "node:test";

import { validateNewRound } from "./entry.ts";
import type { CapHistory, CapHooks, Row } from "./entry.ts";
import { projectCapHistory } from "./node-cap-step.ts";

const sha = (c: string) => c.repeat(40);
const [B1, H1, B2, H2, B3, H3] = [sha("1"), sha("2"), sha("3"), sha("4"), sha("5"), sha("6")];

void test("C1 projectCapHistory gives close-and-redesign round absolute precedence over V_LAND", () => {
  const cap: Row = {
    event: "review-cap",
    repo: "demo",
    ref: "PR-7",
    decision: "final-review",
    worker_run: "final",
    base: B1,
    head: H1,
  };
  const vLand: Row = {
    event: "review-round",
    repo: "demo",
    ref: "PR-7",
    run_id: "final",
    base: B1,
    head: H1,
    cap_decision: "land",
    result: "clean",
    dirty: false,
  };
  const rebaseReject: Row = {
    event: "review-round",
    repo: "demo",
    ref: "PR-7",
    run_id: "rev-b2",
    base: B2,
    head: H2,
    full_rebase: true,
    cap_decision: "close-and-redesign",
    result: "findings",
    finding_classes: { security: 1 },
    dirty: false,
  };
  const history = projectCapHistory([
    [0, cap],
    [1, vLand],
    [2, rebaseReject],
  ]);
  assert.equal(history.final.run_id, "rev-b2");
  assert.equal(history.final.cap_decision, "close-and-redesign");
});

void test("C1 projectCapHistory gives close-and-redesign cap precedence even without cap_v1", () => {
  const closeCap: Row = {
    event: "review-cap",
    repo: "demo",
    ref: "PR-7",
    decision: "close-and-redesign",
  };
  const laterFinal: Row = {
    event: "review-cap",
    repo: "demo",
    ref: "PR-7",
    decision: "final-review",
    worker_run: "final",
  };
  const history = projectCapHistory([
    [0, closeCap],
    [1, laterFinal],
  ]);
  assert.equal(history.decision.decision, "close-and-redesign");
});

void test("C1 validateNewRound blocks new post-cap rebase rounds once close-and-redesign is in rounds", () => {
  const vLand: Row = { run_id: "final", cap_decision: "land", base: B1, head: H1 };
  const rebaseReject: Row = {
    run_id: "rev-b2",
    full_rebase: true,
    cap_decision: "close-and-redesign",
    base: B2,
    head: H2,
  };
  const seen: CapHistory = {
    rounds: [vLand, rebaseReject],
    decision: { decision: "final-review", worker_run: "final", base: B1, head: H1 },
    final: vLand,
    snapshots: [],
  };
  const hooks: CapHooks = {
    retry: () => "<retry>",
    capCommand: (ref, repo) => `<cap ${String(ref)} ${String(repo)}>`,
    patch: {
      patchId: () => ({ patch: ["sha1", "ab"] }),
      observe: (r) => ({ source: "checkout", supplied: r.base }),
      compare: () => ({ kind: "patch-changed" }),
      retry: () => "<retry>",
    },
    hygieneDelta: () => false,
    roundPolicy: () => ({}),
    history: () => seen,
    correctionPolicy: (o) => o,
    unresolvedSlot: () => false,
    prCoordinates: () => undefined,
    capAction: () => "<capAction>",
    replayCycle: () => ({ slot: seen.decision, final: vLand }),
    validateCycle: () => undefined,
    acceptVerdict: () => ({}),
    checkCapRebase: () => ({ full_rebase: true, cap_decision: "land" }),
    selectedReview: () => true,
    updatedRangeAction: () => "<updated>",
    capRuns: () => new Set<string>(),
  };
  const row: Row = {
    event: "review-round",
    run_id: "rev-b3",
    repo: "demo",
    ref: "PR-7",
    base: B3,
    head: H3,
    dirty: false,
    result: "clean",
    role: "reviewer",
    provider: "p",
    model: "m",
    effort: "high",
  };
  const options: Row = {
    max_rounds: 3,
    on_cap: "final-review",
    post_cap_fix_review: "once",
    round_counting: "patch",
  };
  const step = validateNewRound(row, options, { base: B3, head: H3 }, hooks);
  assert.equal(step.kind, "invalid");
  assert.equal(step.message, "run <cap PR-7 demo>");
});
