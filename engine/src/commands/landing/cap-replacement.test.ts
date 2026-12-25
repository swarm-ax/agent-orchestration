// Unit tests for #1894 cross-family final-review replacement projection (`cap-replacement.ts`):
// covers cases 1-13 (including 6a, 6b, 7a, 7b), convergence invariant, state-machine matrix,
// rollout flag defaulting off, and silent Defer on unsupported shapes.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../review/report-text.ts";
import {
  claimReplacementLocked,
  DEFAULT_EMIT_REPLACEMENT,
  evaluateReplacementLanding,
  planReplacementDispatch,
  planReplacementRound,
  projectCapSlot,
  SLOT_TRANSITIONS,
} from "./cap-replacement.ts";
import type { ReplacementContext, WorkerState } from "./cap-replacement.ts";

const B = "1".repeat(40);
const H1 = "a".repeat(40);
const H2 = "b".repeat(40);
const CYCLE = "cycle-1";
const FAMILIES: Record<string, string> = {
  "gpt-5": "openai",
  "gpt-5-mini": "openai",
  "gemini-2.5-pro": "google",
  "claude-opus": "anthropic",
};
const resolveFamily = (model: unknown): string | undefined =>
  typeof model === "string" ? FAMILIES[model] : undefined;

const ctx = (emitReplacement = true): ReplacementContext => ({
  a: { risk: "high" },
  root: "/tmp/repo",
  repo: "org/example",
  ref: "PR-42",
  resolveFamily,
  emitReplacement,
});

const fallbackCap = (workerRun = "run-same-1") => ({
  event: "review-cap",
  repo: "org/example",
  ref: "PR-42",
  decision: "final-review",
  cycle: CYCLE,
  base: B,
  head: H1,
  selection: "sel-same-1",
  worker_run: workerRun,
  ts: "2026-12-24T00:00:00Z",
});

const roundRow = (overrides: Record<string, unknown> = {}) => ({
  event: "review-round",
  repo: "org/example",
  ref: "PR-42",
  base: B,
  head: H1,
  dirty: false,
  role: "reviewer",
  provider: "openai",
  effort: "high",
  model: "gpt-5-mini",
  implementer: "gpt-5",
  run_id: "run-same-1",
  result: "clean",
  cap_decision: "land",
  ...overrides,
});

test("Case 1 + convergence: cross-family replacement supersedes same-family fallback on exact (base, head)", () => {
  const caps = [fallbackCap()];
  const rounds = [roundRow()];
  const p0 = projectCapSlot({ caps, rounds, base: B, head: H1, obligationOpen: true, resolveFamily });
  assert.equal(p0.state, "fallback-open");

  const bound = planReplacementDispatch(
    p0,
    {
      selection: "sel-cross-1",
      workerRun: "run-cross-1",
      reviewerModel: "gemini-2.5-pro",
      implementerModel: "gpt-5",
      now: "2026-12-24T01:00:00Z",
    },
    ctx(true),
  );
  assert.equal(bound.kind, "bound");
  assert.equal(bound.mode, "bind");
  assert.equal(bound.row?.replaces_worker_run, "run-same-1");
  assert.equal(bound.row?.worker_run, "run-cross-1");

  const caps1 = [...caps, bound.row!];
  const p1 = projectCapSlot({ caps: caps1, rounds, base: B, head: H1, obligationOpen: true, resolveFamily });
  assert.equal(p1.state, "replacement-bound-live");

  const rec = planReplacementRound(
    p1,
    roundRow({ run_id: "run-cross-1", model: "gemini-2.5-pro", provider: "google", cap_decision: undefined }),
    ctx(true),
  );
  assert.equal(rec.kind, "recorded");
  assert.equal(rec.capDecision, "land");
  assert.equal(rec.nextState, "satisfied");

  const p2 = projectCapSlot({
    caps: caps1,
    rounds: [...rounds, rec.row],
    base: B,
    head: H1,
    obligationOpen: true,
    resolveFamily,
  });
  assert.equal(p2.state, "satisfied");
  const land = evaluateReplacementLanding(p2, ctx(true));
  assert.equal(land.kind, "allow");
  assert.equal(land.clearsPendingVerification, true);
});

test("Case 2: blocking cross-family replacement records close-and-redesign and supersedes earlier same-family land", () => {
  const caps = [
    fallbackCap(),
    { ...fallbackCap("run-cross-1"), selection: "sel-cross-1", replaces_worker_run: "run-same-1" },
  ];
  const rounds = [roundRow()];
  const p1 = projectCapSlot({ caps, rounds, base: B, head: H1, obligationOpen: true, resolveFamily });
  const rec = planReplacementRound(
    p1,
    roundRow({
      run_id: "run-cross-1",
      model: "gemini-2.5-pro",
      provider: "google",
      result: "findings",
      finding_classes: { security: 1 },
      cap_decision: undefined,
    }),
    ctx(true),
  );
  assert.equal(rec.kind, "recorded");
  assert.equal(rec.capDecision, "close-and-redesign");
  assert.equal(rec.nextState, "closed");
  assert.match(rec.action ?? "", /--close-and-redesign/);

  const p2 = projectCapSlot({ caps, rounds: [...rounds, rec.row], base: B, head: H1, obligationOpen: true, resolveFamily });
  assert.equal(p2.state, "closed");
});

test("Case 3: another same-family reviewer is rejected and points to select --final-review", () => {
  const p0 = projectCapSlot({
    caps: [fallbackCap()],
    rounds: [roundRow()],
    base: B,
    head: H1,
    obligationOpen: true,
    resolveFamily,
  });
  const rej = planReplacementDispatch(
    p0,
    {
      selection: "sel-same-2",
      workerRun: "run-same-2",
      reviewerModel: "gpt-5-mini",
      implementerModel: "gpt-5",
      now: "2026-12-24T01:00:00Z",
    },
    ctx(true),
  );
  assert.equal(rej.kind, "rejected");
  assert.match(rej.nextCommand, /select\b.*--final-review/);
});

test("Case 4 & Case 12: already-satisfied cross-family or no open obligation refuses replacement and names land-check", () => {
  const crossDone = projectCapSlot({
    caps: [fallbackCap("run-cross-0")],
    rounds: [roundRow({ run_id: "run-cross-0", model: "gemini-2.5-pro", provider: "google" })],
    base: B,
    head: H1,
    obligationOpen: true,
    resolveFamily,
  });
  assert.equal(crossDone.state, "satisfied");
  const r4 = planReplacementDispatch(
    crossDone,
    {
      selection: "sel-2",
      workerRun: "run-cross-2",
      reviewerModel: "claude-opus",
      implementerModel: "gpt-5",
      now: "2026-12-24T01:00:00Z",
    },
    ctx(true),
  );
  assert.equal(r4.kind, "rejected");
  assert.match(r4.nextCommand, /land-check/);

  // Case 12: same-family final with NO open obligation
  const noOblig = projectCapSlot({
    caps: [fallbackCap()],
    rounds: [roundRow()],
    base: B,
    head: H1,
    obligationOpen: false,
    resolveFamily,
  });
  assert.equal(noOblig.state, "satisfied");
  const r12 = planReplacementDispatch(
    noOblig,
    {
      selection: "sel-2",
      workerRun: "run-cross-2",
      reviewerModel: "gemini-2.5-pro",
      implementerModel: "gpt-5",
      now: "2026-12-24T01:00:00Z",
    },
    ctx(true),
  );
  assert.equal(r12.kind, "rejected");
  assert.match(r12.nextCommand, /land-check/);
});

test("Case 5: terminal close-and-redesign cannot be overturned by cross-family review", () => {
  const p = projectCapSlot({
    caps: [fallbackCap()],
    rounds: [roundRow({ cap_decision: "close-and-redesign", result: "regression" })],
    base: B,
    head: H1,
    obligationOpen: true,
    resolveFamily,
  });
  assert.equal(p.state, "closed");
  const rej = planReplacementDispatch(
    p,
    {
      selection: "sel-cross",
      workerRun: "run-cross-1",
      reviewerModel: "gemini-2.5-pro",
      implementerModel: "gpt-5",
      now: "2026-12-24T01:00:00Z",
    },
    ctx(true),
  );
  assert.equal(rej.kind, "rejected");
  assert.match(rej.nextCommand, /--close-and-redesign/);
});

test("Case 6a & 6b: invalid shape rejected; UNEXECUTED held and cleared by same bound worker completing round", () => {
  const caps = [
    fallbackCap(),
    { ...fallbackCap("run-cross-1"), selection: "sel-cross-1", replaces_worker_run: "run-same-1" },
  ];
  const rounds = [roundRow()];
  const pBound = projectCapSlot({ caps, rounds, base: B, head: H1, obligationOpen: true, resolveFamily });

  // 6a: dirty / delta / scope / wrong range rejected
  for (const bad of [
    { dirty: true },
    { delta_from: H2 },
    { scope: "range-diff" },
    { head: H2 },
  ]) {
    const rej = planReplacementRound(
      pBound,
      roundRow({ run_id: "run-cross-1", model: "gemini-2.5-pro", provider: "google", cap_decision: undefined, ...bad }),
      ctx(true),
    );
    assert.equal(rej.kind, "rejected");
    assert.match(rej.nextCommand, /review-round\b.*--base/);
  }

  // 6b: UNEXECUTED holds and names completing review-round for SAME bound worker
  const held = planReplacementRound(
    pBound,
    roundRow({
      run_id: "run-cross-1",
      model: "gemini-2.5-pro",
      provider: "google",
      unexecuted: ["unit-shards"],
      cap_decision: undefined,
    }),
    ctx(true),
  );
  assert.equal(held.kind, "held-unexecuted");
  assert.equal(held.nextState, "replacement-unexecuted");
  assert.match(held.nextCommand, /review-round\b.*run-cross-1/);

  const roundsAfterHeld = [...rounds, held.row];
  const pUnexec = projectCapSlot({
    caps,
    rounds: roundsAfterHeld,
    base: B,
    head: H1,
    obligationOpen: true,
    resolveFamily,
    // Even if worker later ended, a binding with a recorded round CANNOT be displaced (7a/7b)
    workerStatus: () => "ended",
  });
  assert.equal(pUnexec.state, "replacement-unexecuted");
  const noDisplace = planReplacementDispatch(
    pUnexec,
    {
      selection: "sel-cross-2",
      workerRun: "run-cross-2",
      reviewerModel: "claude-opus",
      implementerModel: "gpt-5",
      now: "2026-12-24T02:00:00Z",
    },
    ctx(true),
  );
  assert.equal(noDisplace.kind, "rejected");
  assert.match(noDisplace.nextCommand, /review-round\b.*run-cross-1/);

  // Same bound worker records completing clean round -> transitions to satisfied!
  const done = planReplacementRound(
    pUnexec,
    roundRow({ run_id: "run-cross-1", model: "gemini-2.5-pro", provider: "google", cap_decision: undefined }),
    ctx(true),
  );
  assert.equal(done.kind, "recorded");
  assert.equal(done.capDecision, "land");
  assert.equal(done.nextState, "satisfied");
});

test("Case 7a & 7b: live worker cannot be displaced; unrecorded verified-ended worker can rebind", () => {
  const caps = [
    fallbackCap(),
    { ...fallbackCap("run-cross-1"), selection: "sel-cross-1", replaces_worker_run: "run-same-1" },
  ];
  const rounds = [roundRow()];

  // 7a: live worker -> exact replay succeeds, third pair rejected
  const pLive = projectCapSlot({
    caps,
    rounds,
    base: B,
    head: H1,
    obligationOpen: true,
    resolveFamily,
    workerStatus: (): WorkerState => "live",
  });
  assert.equal(pLive.state, "replacement-bound-live");
  const replay = planReplacementDispatch(
    pLive,
    {
      selection: "sel-cross-1",
      workerRun: "run-cross-1",
      reviewerModel: "gemini-2.5-pro",
      implementerModel: "gpt-5",
      now: "2026-12-24T01:00:00Z",
    },
    ctx(true),
  );
  assert.equal(replay.kind, "bound");
  assert.equal(replay.mode, "replay");
  assert.equal(replay.row, undefined);

  const third = planReplacementDispatch(
    pLive,
    {
      selection: "sel-cross-2",
      workerRun: "run-cross-2",
      reviewerModel: "claude-opus",
      implementerModel: "gpt-5",
      now: "2026-12-24T01:00:00Z",
    },
    ctx(true),
  );
  assert.equal(third.kind, "rejected");
  assert.match(third.nextCommand, /--selection=sel-cross-1/);
  assert.match(third.nextCommand, /--worker-run=run-cross-1/);

  // 7b: unrecorded verified-ended/failed worker -> rebind accepted
  for (const status of ["ended", "failed"] as const) {
    const pEnded = projectCapSlot({
      caps,
      rounds,
      base: B,
      head: H1,
      obligationOpen: true,
      resolveFamily,
      workerStatus: () => status,
    });
    assert.equal(pEnded.state, "replacement-bound-ended");
    const rebind = planReplacementDispatch(
      pEnded,
      {
        selection: "sel-cross-2",
        workerRun: "run-cross-2",
        reviewerModel: "claude-opus",
        implementerModel: "gpt-5",
        now: "2026-12-24T02:00:00Z",
      },
      ctx(true),
    );
    assert.equal(rebind.kind, "bound");
    assert.equal(rebind.mode, "rebind");
    assert.equal(rebind.row?.replaces_worker_run, "run-cross-1");
    assert.equal(rebind.row?.worker_run, "run-cross-2");
  }
});

test("Case 8, 9, 10, 11, 13: range moved, land-check direct command, concurrency, unknown family, rollout flag off", () => {
  const caps = [fallbackCap()];
  const rounds = [roundRow()];

  // Case 8: head moved -> route to cap-update
  const pMoved = projectCapSlot({ caps, rounds, base: B, head: H2, obligationOpen: true, resolveFamily });
  assert.equal(pMoved.state, "range-moved");
  assert.equal(evaluateReplacementLanding(pMoved, ctx(true)).kind, "route-cap-update");

  // Case 9: land-check hold names select --final-review directly (not plain select)
  const pOpen = projectCapSlot({ caps, rounds, base: B, head: H1, obligationOpen: true, resolveFamily });
  const l9 = evaluateReplacementLanding(pOpen, ctx(true));
  assert.equal(l9.kind, "hold");
  assert.match(l9.nextCommand, /select\b.*--final-review/);

  // Case 10: two concurrent claims serialized under lock -> exactly one binding appended
  const ledgerCaps = [...caps];
  let locks = 0;
  const ports = {
    lock: <T>(work: () => T) => {
      locks++;
      return work();
    },
    readHistory: () => ({ caps: [...ledgerCaps], rounds }),
    append: (row: Record<string, unknown>) => {
      ledgerCaps.push(row as ReturnType<typeof fallbackCap>);
    },
  };
  const c1 = claimReplacementLocked(
    {
      base: B,
      head: H1,
      obligationOpen: true,
      claim: {
        selection: "sel-a",
        workerRun: "run-a",
        reviewerModel: "gemini-2.5-pro",
        implementerModel: "gpt-5",
        now: "2026-12-24T01:00:00Z",
      },
      ctx: ctx(true),
    },
    ports,
  );
  const c2 = claimReplacementLocked(
    {
      base: B,
      head: H1,
      obligationOpen: true,
      claim: {
        selection: "sel-b",
        workerRun: "run-b",
        reviewerModel: "claude-opus",
        implementerModel: "gpt-5",
        now: "2026-12-24T01:00:01Z",
      },
      ctx: ctx(true),
    },
    ports,
  );
  assert.equal(locks, 2);
  assert.equal(c1.kind, "bound");
  assert.equal(c2.kind, "rejected");
  assert.equal(ledgerCaps.length, 2);
  assert.match(c2.nextCommand, /--worker-run=run-a/);

  // Case 11: unknown family is NEVER treated as cross-family
  const r11 = planReplacementDispatch(
    pOpen,
    {
      selection: "sel-unk",
      workerRun: "run-unk",
      reviewerModel: "mystery-model",
      implementerModel: "gpt-5",
      now: "2026-12-24T01:00:00Z",
    },
    ctx(true),
  );
  assert.equal(r11.kind, "rejected");
  assert.match(r11.action, /catalog\.local\.yaml|orch\.py check/);

  // Case 13: rollout flag defaults OFF and refuses to emit replaces_worker_run
  assert.equal(DEFAULT_EMIT_REPLACEMENT, false);
  const r13 = planReplacementDispatch(
    pOpen,
    {
      selection: "sel-c",
      workerRun: "run-c",
      reviewerModel: "gemini-2.5-pro",
      implementerModel: "gpt-5",
      now: "2026-12-24T01:00:00Z",
    },
    { a: {}, root: "/tmp/repo", repo: "org/example", ref: "PR-42", resolveFamily },
  );
  assert.equal(r13.kind, "rejected");
  assert.equal(r13.code, "rollout-disabled");

  // Transition table has every state x event cell
  assert.equal(Object.keys(SLOT_TRANSITIONS).length, 8);
});

test("silent Defer on unsupported shapes before any lock or write", () => {
  let locked = false;
  assert.throws(
    () =>
      claimReplacementLocked(
        {
          base: B,
          head: H1,
          obligationOpen: true,
          claim: {
            selection: "sel-1",
            workerRun: "run-1",
            reviewerModel: "gemini-2.5-pro",
            implementerModel: "gpt-5",
            now: "2026-12-24T01:00:00Z",
          },
          ctx: { ...ctx(true), ref: "PR-\u00e9" },
        },
        {
          lock: (work) => {
            locked = true;
            return work();
          },
          readHistory: () => ({ caps: [], rounds: [] }),
          append: () => {
            throw new Error("must not write");
          },
        },
      ),
    Defer,
  );
  assert.equal(locked, false);
});
