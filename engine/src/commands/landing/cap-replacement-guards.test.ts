// Pre-lock fail-closed invariant tests (TC-12..TC-14) for `cap-replacement.ts`.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Defer } from "../review/report-text.ts";
import { claimReplacementLocked, type ReplacementContext } from "./cap-replacement.ts";

const [B, H1, H2] = ["1".repeat(40), "a".repeat(40), "b".repeat(40)];
const FAMS: Record<string, string> = {
  "gpt-5": "openai",
  "gpt-5-mini": "openai",
  "gemini-2.5-pro": "google",
};
const ctx = (): ReplacementContext => ({
  a: { risk: "high" },
  root: "/tmp/repo",
  repo: "org/example",
  ref: "PR-42",
  resolveFamily: (m: unknown) => (typeof m === "string" ? FAMS[m] : undefined),
  emitReplacement: true,
});
const capRow = (workerRun = "run-same-1") => ({
  event: "review-cap",
  repo: "org/example",
  ref: "PR-42",
  decision: "final-review",
  cycle: "cycle-1",
  base: B,
  head: H1,
  selection: "sel-same-1",
  worker_run: workerRun,
  ts: "2026-12-24T00:00:00Z",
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
const claim = (selection: string, workerRun: string) => ({
  selection,
  workerRun,
  reviewerModel: "gemini-2.5-pro",
  implementerModel: "gpt-5",
  now: "2026-12-24T01:00:00Z",
});

void test("TC-12..TC-14: all pre-lock fail-closed guards keep zero locks, zero writes, and exact dynamic reason", () => {
  const mkSpies = (caps: Record<string, unknown>[], rounds: Record<string, unknown>[]) => {
    let locks = 0;
    let appends = 0;
    return {
      counts: () => ({ locks, appends }),
      ports: {
        lock: <T>(work: () => T) => {
          locks += 1;
          return work();
        },
        readHistory: () => ({ caps, rounds }),
        append: () => {
          appends += 1;
          throw new Error("must not append");
        },
      },
    };
  };
  const baseInput = {
    base: B,
    head: H1,
    obligationOpen: true,
    claim: claim("sel-1", "run-1"),
    ctx: ctx(),
  };

  // TC-12: non-SHA base/head, empty caps, trailing non-final-review row, malformed trailing row
  const tc12Cases: [
    Partial<typeof baseInput>,
    Record<string, unknown>[],
    Record<string, unknown>[],
  ][] = [
    [{ base: "not-a-sha" }, [capRow()], []],
    [{ head: "short" }, [capRow()], []],
    [{}, [], []],
    [{}, [capRow(), { event: "review-cap", decision: "ask" }], [roundRow()]],
    [{}, [capRow(), { event: "review-cap", decision: "final-review", base: B }], [roundRow()]],
  ];
  for (const [patch, caps, rounds] of tc12Cases) {
    const spies = mkSpies(caps, rounds);
    assert.throws(() => claimReplacementLocked({ ...baseInput, ...patch }, spies.ports), Defer);
    assert.deepEqual(spies.counts(), { locks: 0, appends: 0 });
  }

  // TC-13: dirty/delta/scope final round, blocking/unclassified finding, bad cap_decision
  const tc13Rounds: Record<string, unknown>[] = [
    roundRow({ dirty: true, cap_decision: "land" }),
    roundRow({ delta_from: H2, cap_decision: "land" }),
    roundRow({ scope: "range-diff", cap_decision: "land" }),
    roundRow({ result: "regression", cap_decision: "land" }),
    roundRow({ result: "findings", finding_classes: { security: 1 }, cap_decision: "land" }),
    roundRow({ result: "clean", cap_decision: undefined }),
  ];
  for (const badRound of tc13Rounds) {
    const spies = mkSpies([capRow()], [badRound]);
    assert.throws(() => claimReplacementLocked(baseInput, spies.ports), Defer);
    assert.deepEqual(spies.counts(), { locks: 0, appends: 0 });
  }

  // TC-14 (negative control): non-ASCII ctx.ref preserves pinned dynamic reason `bad ${k}` and empty worker_run key
  const nonAscii = mkSpies([capRow()], [roundRow()]);
  assert.throws(
    () =>
      claimReplacementLocked({ ...baseInput, ctx: { ...ctx(), ref: "PR-\u00e9" } }, nonAscii.ports),
    (err: unknown) => err instanceof Defer && err.message === "bad ctx",
  );
  assert.deepEqual(nonAscii.counts(), { locks: 0, appends: 0 });

  const badWorker = mkSpies([capRow()], [roundRow()]);
  assert.throws(
    () => claimReplacementLocked({ ...baseInput, claim: claim("sel-1", "   ") }, badWorker.ports),
    (err: unknown) => err instanceof Defer && err.message === "invalid worker_run key",
  );
  assert.deepEqual(badWorker.counts(), { locks: 0, appends: 0 });
});
