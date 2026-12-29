// Unit tests for #1894 cross-family final-review replacement projection (`cap-replacement.ts`):
// covers cases 1-13 (including 6a, 6b, 7a, 7b), convergence invariant, 8x7 state-machine matrix,
// rollout default and explicit opt-out, non-fresh worker guard, and silent Defer on unsupported shapes.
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
  type ReplacementContext,
  type WorkerState,
} from "./cap-replacement.ts";

const [B, H1, H2, CYCLE] = ["1".repeat(40), "a".repeat(40), "b".repeat(40), "cycle-1"];
const FAMS: Record<string, string> = {
  "gpt-5": "openai",
  "gpt-5-mini": "openai",
  "gemini-2.5-pro": "google",
  "claude-opus": "anthropic",
};
const resolveFamily = (m: unknown) => (typeof m === "string" ? FAMS[m] : undefined);
const hasAll = (text: string, ...parts: string[]) => parts.every((p) => text.includes(p));
const ctx = (emitReplacement = true): ReplacementContext => ({
  a: { risk: "high" },
  root: "/tmp/repo",
  repo: "org/example",
  ref: "PR-42",
  resolveFamily,
  emitReplacement,
});
const capRow = (workerRun = "run-same-1", extra: Record<string, unknown> = {}) => ({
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
  ...extra,
});
const roundRow = (extra: Record<string, unknown> = {}) => ({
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
  ...extra,
});
const claim = (
  selection: string,
  workerRun: string,
  reviewerModel = "gemini-2.5-pro",
  extra: Record<string, unknown> = {},
) => ({
  selection,
  workerRun,
  reviewerModel,
  implementerModel: "gpt-5",
  now: "2026-12-24T01:00:00Z",
  ...extra,
});
const proj = (
  caps: Record<string, unknown>[],
  rounds: Record<string, unknown>[],
  opts: { head?: string; obligationOpen?: boolean; workerStatus?: (w: string) => WorkerState } = {},
) =>
  projectCapSlot({
    caps,
    rounds,
    base: B,
    head: opts.head ?? H1,
    obligationOpen: opts.obligationOpen ?? true,
    resolveFamily,
    workerStatus: opts.workerStatus,
  });

void test("Case 1 + convergence: cross-family replacement supersedes same-family fallback on exact (base, head)", () => {
  const [caps, rounds] = [[capRow()], [roundRow()]];
  const p0 = proj(caps, rounds);
  assert.equal(p0.state, "fallback-open");
  const bound = planReplacementDispatch(p0, claim("sel-cross-1", "run-cross-1"), ctx());
  assert.equal(bound.kind, "bound");
  assert.equal(bound.mode, "bind");
  assert.ok(bound.row !== undefined);
  assert.equal(bound.row.replaces_worker_run, "run-same-1");
  assert.equal(bound.row.worker_run, "run-cross-1");

  const caps1 = [...caps, bound.row];
  const p1 = proj(caps1, rounds);
  assert.equal(p1.state, "replacement-bound-live");
  const cross = roundRow({
    run_id: "run-cross-1",
    model: "gemini-2.5-pro",
    provider: "google",
    cap_decision: undefined,
  });
  const rec = planReplacementRound(p1, cross, ctx());
  assert.equal(rec.kind, "recorded");
  assert.equal(rec.capDecision, "land");
  assert.equal(rec.nextState, "satisfied");

  const p2 = proj(caps1, [...rounds, rec.row]);
  assert.equal(p2.state, "satisfied");
  const land = evaluateReplacementLanding(p2, ctx());
  assert.equal(land.kind, "allow");
  assert.equal(land.clearsPendingVerification, true);
});

void test("Case 2: blocking cross-family replacement records close-and-redesign and supersedes earlier same-family land", () => {
  const caps = [
    capRow(),
    capRow("run-cross-1", { selection: "sel-cross-1", replaces_worker_run: "run-same-1" }),
  ];
  const rounds = [roundRow()];
  const p1 = proj(caps, rounds);
  const blocking = roundRow({
    run_id: "run-cross-1",
    model: "gemini-2.5-pro",
    provider: "google",
    result: "findings",
    finding_classes: { security: 1 },
    cap_decision: undefined,
  });
  const rec = planReplacementRound(p1, blocking, ctx());
  assert.equal(rec.kind, "recorded");
  assert.equal(rec.capDecision, "close-and-redesign");
  assert.equal(rec.nextState, "closed");
  assert.ok(hasAll(rec.action ?? "", "--close-and-redesign"));
  assert.equal(proj(caps, [...rounds, rec.row]).state, "closed");
});

void test("Case 3: another same-family reviewer is rejected and points to select --final-review", () => {
  const p0 = proj([capRow()], [roundRow()]);
  const rej = planReplacementDispatch(p0, claim("sel-same-2", "run-same-2", "gpt-5-mini"), ctx());
  assert.equal(rej.kind, "rejected");
  assert.ok(hasAll(rej.nextCommand, "select", "--final-review"));
});

void test("Case 4 & Case 12: already-satisfied cross-family or no open obligation refuses replacement and names land-check", () => {
  const crossDone = proj(
    [capRow("run-cross-0")],
    [roundRow({ run_id: "run-cross-0", model: "gemini-2.5-pro", provider: "google" })],
  );
  assert.equal(crossDone.state, "satisfied");
  const r4 = planReplacementDispatch(
    crossDone,
    claim("sel-2", "run-cross-2", "claude-opus"),
    ctx(),
  );
  assert.equal(r4.kind, "rejected");
  assert.ok(hasAll(r4.nextCommand, "land-check"));

  const noOblig = proj([capRow()], [roundRow()], { obligationOpen: false });
  assert.equal(noOblig.state, "satisfied");
  const r12 = planReplacementDispatch(noOblig, claim("sel-2", "run-cross-2"), ctx());
  assert.equal(r12.kind, "rejected");
  assert.ok(hasAll(r12.nextCommand, "land-check"));
});

void test("Case 5: terminal close-and-redesign cannot be overturned by cross-family review", () => {
  const p = proj(
    [capRow()],
    [roundRow({ cap_decision: "close-and-redesign", result: "regression" })],
  );
  assert.equal(p.state, "closed");
  const rej = planReplacementDispatch(p, claim("sel-cross", "run-cross-1"), ctx());
  assert.equal(rej.kind, "rejected");
  assert.ok(hasAll(rej.nextCommand, "--close-and-redesign"));
});

void test("Case 6a & 6b: invalid shape rejected; UNEXECUTED held and cleared by same bound worker completing round", () => {
  const caps = [
    capRow(),
    capRow("run-cross-1", { selection: "sel-cross-1", replaces_worker_run: "run-same-1" }),
  ];
  const rounds = [roundRow()];
  const pBound = proj(caps, rounds);
  const crossBase = {
    run_id: "run-cross-1",
    model: "gemini-2.5-pro",
    provider: "google",
    cap_decision: undefined,
  };

  for (const bad of [{ dirty: true }, { delta_from: H2 }, { scope: "range-diff" }, { head: H2 }]) {
    const rej = planReplacementRound(pBound, roundRow({ ...crossBase, ...bad }), ctx());
    assert.equal(rej.kind, "rejected");
    assert.ok(hasAll(rej.nextCommand, "review-round", "--base"));
  }

  const held = planReplacementRound(
    pBound,
    roundRow({ ...crossBase, unexecuted: ["unit-shards"] }),
    ctx(),
  );
  assert.equal(held.kind, "held-unexecuted");
  assert.equal(held.nextState, "replacement-unexecuted");
  assert.ok(hasAll(held.nextCommand, "review-round", "run-cross-1"));

  const pUnexec = proj(caps, [...rounds, held.row], { workerStatus: () => "ended" });
  assert.equal(pUnexec.state, "replacement-unexecuted");
  const noDisp = planReplacementDispatch(pUnexec, claim("sel-c2", "run-c2", "claude-opus"), ctx());
  assert.equal(noDisp.kind, "rejected");
  assert.ok(hasAll(noDisp.nextCommand, "review-round", "run-cross-1"));

  const done = planReplacementRound(pUnexec, roundRow(crossBase), ctx());
  assert.equal(done.kind, "recorded");
  assert.equal(done.capDecision, "land");
  assert.equal(done.nextState, "satisfied");
});

void test("Case 7a & 7b: live worker cannot be displaced; unrecorded verified-ended worker can rebind", () => {
  const caps = [
    capRow(),
    capRow("run-cross-1", { selection: "sel-cross-1", replaces_worker_run: "run-same-1" }),
  ];
  const rounds = [roundRow()];

  const pLive = proj(caps, rounds, { workerStatus: () => "live" });
  assert.equal(pLive.state, "replacement-bound-live");
  const replay = planReplacementDispatch(pLive, claim("sel-cross-1", "run-cross-1"), ctx());
  assert.equal(replay.kind, "bound");
  assert.equal(replay.mode, "replay");
  assert.equal(replay.row, undefined);

  const third = planReplacementDispatch(
    pLive,
    claim("sel-cross-2", "run-cross-2", "claude-opus"),
    ctx(),
  );
  assert.equal(third.kind, "rejected");
  assert.ok(hasAll(third.nextCommand, "--selection=sel-cross-1", "--worker-run=run-cross-1"));

  for (const status of ["ended", "failed"] as const) {
    const pEnded = proj(caps, rounds, { workerStatus: () => status });
    assert.equal(pEnded.state, "replacement-bound-ended");
    const rebind = planReplacementDispatch(
      pEnded,
      claim("sel-cross-2", "run-cross-2", "claude-opus"),
      ctx(),
    );
    assert.equal(rebind.kind, "bound");
    assert.equal(rebind.mode, "rebind");
    assert.ok(rebind.row !== undefined);
    assert.equal(rebind.row.replaces_worker_run, "run-cross-1");
    assert.equal(rebind.row.worker_run, "run-cross-2");
  }
});

void test("Case 8, 9, 10, 11, 13: range moved, land-check direct command, concurrency, unknown family, rollout flag, matrix", () => {
  const [caps, rounds] = [[capRow()], [roundRow()]];

  const pMoved = proj(caps, rounds, { head: H2 });
  assert.equal(pMoved.state, "range-moved");
  assert.equal(evaluateReplacementLanding(pMoved, ctx()).kind, "route-cap-update");

  const pOpen = proj(caps, rounds);
  const l9 = evaluateReplacementLanding(pOpen, ctx());
  assert.equal(l9.kind, "hold");
  assert.ok(hasAll(l9.nextCommand, "select", "--final-review"));

  const ledgerCaps: Record<string, unknown>[] = [...caps];
  let locks = 0;
  const ports = {
    lock: <T>(work: () => T) => (locks++, work()),
    readHistory: () => ({ caps: [...ledgerCaps], rounds }),
    append: (row: Record<string, unknown>) => void ledgerCaps.push(row),
  };
  const c1 = claimReplacementLocked(
    { base: B, head: H1, obligationOpen: true, claim: claim("sel-a", "run-a"), ctx: ctx() },
    ports,
  );
  const c2 = claimReplacementLocked(
    {
      base: B,
      head: H1,
      obligationOpen: true,
      claim: claim("sel-b", "run-b", "claude-opus"),
      ctx: ctx(),
    },
    ports,
  );
  assert.equal(locks, 2);
  assert.equal(c1.kind, "bound");
  assert.equal(c2.kind, "rejected");
  assert.equal(ledgerCaps.length, 2);
  assert.ok(hasAll(c2.nextCommand, "--worker-run=run-a"));

  const r11 = planReplacementDispatch(pOpen, claim("sel-unk", "run-unk", "mystery-model"), ctx());
  assert.equal(r11.kind, "rejected");
  assert.ok(r11.action.includes("catalog.local.yaml") || r11.action.includes("orch.py check"));

  assert.equal(DEFAULT_EMIT_REPLACEMENT, true);
  const defaultCtx = { ...ctx(), emitReplacement: undefined };
  const candidate = claim("sel-c", "run-c");
  assert.equal(planReplacementDispatch(pOpen, candidate, defaultCtx).kind, "bound");
  const r13 = planReplacementDispatch(pOpen, candidate, ctx(false));
  assert.equal(r13.kind, "rejected");
  assert.equal(r13.code, "rollout-disabled");

  const states = Object.keys(SLOT_TRANSITIONS) as (keyof typeof SLOT_TRANSITIONS)[];
  assert.equal(states.length, 9);
  for (const s of states) assert.equal(Object.keys(SLOT_TRANSITIONS[s]).length, 7);
  const nonFresh = planReplacementDispatch(
    pOpen,
    claim("sel-a", "run-a", "gemini-2.5-pro", { authorRuns: new Set(["run-a"]) }),
    ctx(),
  );
  assert.equal(nonFresh.kind, "rejected");
  assert.equal(nonFresh.code, "non-fresh-worker");
});

void test("silent Defer on unsupported shapes before any lock or write", () => {
  let locked = false;
  assert.throws(
    () =>
      claimReplacementLocked(
        {
          base: B,
          head: H1,
          obligationOpen: true,
          claim: claim("sel-1", "run-1"),
          ctx: { ...ctx(), ref: "PR-\u00e9" },
        },
        {
          lock: (work) => ((locked = true), work()),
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

void test("F2: unclassified findings rejected with --finding-class; unknown result/finding_classes Defer", () => {
  const caps = [
    capRow(),
    capRow("run-cross-1", { selection: "sel-cross-1", replaces_worker_run: "run-same-1" }),
  ];
  const p1 = proj(caps, [roundRow()]);
  const cross = {
    run_id: "run-cross-1",
    model: "gemini-2.5-pro",
    provider: "google",
    cap_decision: undefined,
  };
  const unclass = planReplacementRound(p1, roundRow({ ...cross, result: "findings" }), ctx());
  assert.equal(unclass.kind, "rejected");
  assert.equal(unclass.code, "unclassified-findings");
  assert.ok(unclass.action.includes("classify the final review findings using --finding-class"));
  assert.ok(hasAll(unclass.nextCommand, "review-round", "--run-id", "run-cross-1"));

  const nonBlock = planReplacementRound(
    p1,
    roundRow({ ...cross, result: "findings", finding_classes: { "follow-up": 1 } }),
    ctx(),
  );
  assert.equal(nonBlock.kind, "recorded");
  assert.equal(nonBlock.capDecision, "land");

  for (const bad of [
    { result: undefined },
    { result: "mystery" },
    { result: "findings", finding_classes: "security" },
    { result: "findings", finding_classes: { bogus: 1 } },
    { result: "findings", finding_classes: { security: 0 } },
  ]) {
    assert.throws(() => planReplacementRound(p1, roundRow({ ...cross, ...bad }), ctx()), Defer);
  }
});

void test("F3: replacement-bound-ended accepts bound worker rc/rb/ru, same-pair replay, and fresh rebind", () => {
  const caps = [
    capRow(),
    capRow("run-cross-1", { selection: "sel-cross-1", replaces_worker_run: "run-same-1" }),
  ];
  const pEnded = proj(caps, [roundRow()], { workerStatus: () => "ended" });
  assert.equal(pEnded.state, "replacement-bound-ended");
  const cross = {
    run_id: "run-cross-1",
    model: "gemini-2.5-pro",
    provider: "google",
    cap_decision: undefined,
  };

  const land = planReplacementRound(pEnded, roundRow(cross), ctx());
  assert.equal(land.kind, "recorded");
  assert.equal(land.capDecision, "land");

  const close = planReplacementRound(pEnded, roundRow({ ...cross, result: "regression" }), ctx());
  assert.equal(close.kind, "recorded");
  assert.equal(close.capDecision, "close-and-redesign");

  const held = planReplacementRound(pEnded, roundRow({ ...cross, unexecuted: ["e2e"] }), ctx());
  assert.equal(held.kind, "held-unexecuted");

  const replay = planReplacementDispatch(pEnded, claim("sel-cross-1", "run-cross-1"), ctx());
  assert.equal(replay.kind, "bound");
  assert.equal(replay.mode, "replay");
});

void test("F4 & F5: pending initial review, empty/malformed cap history, and incomplete rounds never false-allow or false-close", () => {
  assert.throws(() => proj([], []), Defer);
  const pInit = proj([capRow()], []);
  assert.equal(pInit.state, "initial-pending");
  const landInit = evaluateReplacementLanding(pInit, ctx());
  assert.equal(landInit.kind, "hold");
  assert.equal(landInit.code, "final-review-pending");
  assert.ok(hasAll(landInit.nextCommand, "review-round", "run-same-1"));

  for (const badRound of [
    { result: "regression", cap_decision: undefined },
    { result: "findings", finding_classes: { security: 1 }, cap_decision: undefined },
    { dirty: true, cap_decision: "land" },
    { delta_from: H2, cap_decision: "land" },
    { scope: "range-diff", cap_decision: "land" },
    { result: "clean", cap_decision: undefined },
  ]) {
    assert.throws(() => proj([capRow()], [roundRow(badRound)]), Defer);
  }
  // Malformed trailing review-cap row must Defer instead of falling back to caps[-2]
  assert.throws(
    () =>
      proj([capRow(), { event: "review-cap", decision: "final-review", base: B }], [roundRow()]),
    Defer,
  );
  assert.throws(
    () => proj([capRow(), { event: "review-cap", decision: "ask" }], [roundRow()]),
    Defer,
  );
});

void test("F6 & F7: locked claim rejects previously used fallback/failed runs and active-binding names full dispatch-check flags", () => {
  const caps = [
    capRow("run-same-1"),
    capRow("run-cross-1", { selection: "sel-cross-1", replaces_worker_run: "run-same-1" }),
    capRow("run-cross-2", { selection: "sel-cross-2", replaces_worker_run: "run-cross-1" }),
  ];
  const rounds = [roundRow({ run_id: "run-same-1" })];
  const ports = {
    lock: <T>(w: () => T) => w(),
    readHistory: () => ({ caps, rounds }),
    append: () => {
      throw new Error("must not append");
    },
    workerStatus: () => "ended" as WorkerState,
  };
  for (const oldRun of ["run-same-1", "run-cross-1"]) {
    const res = claimReplacementLocked(
      { base: B, head: H1, obligationOpen: true, claim: claim("sel-re", oldRun), ctx: ctx() },
      ports,
    );
    assert.equal(res.kind, "rejected");
    assert.equal(res.code, "non-fresh-worker");
  }

  const withLedger: ReplacementContext = {
    ...ctx(),
    a: { risk: "high", ledger: "/tmp/ledger.jsonl" },
  };
  const pLive = proj(caps.slice(0, 2), rounds, { workerStatus: () => "live" });
  const active = planReplacementDispatch(pLive, claim("sel-3", "run-3", "claude-opus"), withLedger);
  assert.equal(active.kind, "rejected");
  assert.equal(active.code, "active-binding");
  assert.ok(
    hasAll(
      active.nextCommand,
      "dispatch-check",
      "--final-review",
      "--ref",
      "PR-42",
      "--repo-name",
      "org/example",
      "--ledger",
      "/tmp/ledger.jsonl",
      "--selection=sel-cross-1",
      "--worker-run=run-cross-1",
    ),
  );
  assert.equal(active.nextCommand.includes(" --repo "), false);
});

void test("replacement preflight rejects invalid claims and histories before locking", () => {
  const input = {
    base: B,
    head: H1,
    obligationOpen: true,
    claim: claim("s", "worker"),
    ctx: ctx(),
  };
  for (const [change, caps, rounds] of [
    [{ base: "short" }, [capRow()], []],
    [{ claim: claim("s", "bad worker") }, [capRow()], []],
    [{}, [], []],
    [{}, [capRow("")], []],
    [{}, [capRow()], [roundRow({ result: "unsupported" })]],
  ] as const) {
    assert.throws(
      () =>
        claimReplacementLocked(
          { ...input, ...change },
          {
            lock: () => assert.fail("locked before preflight"),
            readHistory: () => ({ caps, rounds }),
            append: () => assert.fail("unexpected append"),
          },
        ),
      Defer,
    );
  }
});

void test("a competing replacement after preflight wins the locked reread", () => {
  const caps = [capRow()];
  const result = claimReplacementLocked(
    { base: B, head: H1, obligationOpen: true, claim: claim("s", "worker"), ctx: ctx() },
    {
      lock: (work) => {
        caps.push(capRow("other", { replaces_worker_run: "run-same-1" }));
        return work();
      },
      readHistory: () => ({ caps: [...caps], rounds: [roundRow()] }),
      append: () => assert.fail("lost race"),
    },
  );
  assert.equal(result.kind, "rejected");
  assert.equal(result.code, "active-binding");
});
