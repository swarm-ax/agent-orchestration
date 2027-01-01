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
      },
    },
  };
};

void test("TC-12..TC-14: pre-lock guards assert exact Defer reason, zero locks/writes, and valid control", () => {
  const baseInput = {
    base: B,
    head: H1,
    obligationOpen: true,
    claim: claim("sel-1", "run-1"),
    ctx: ctx(),
  };

  // Valid-fixture control: exact same fixture binds under lock with 1 lock and 1 append.
  const control = mkSpies([capRow()], [roundRow()]);
  const bound = claimReplacementLocked(baseInput, control.ports);
  assert.equal(bound.kind, "bound");
  assert.deepEqual(control.counts(), { locks: 1, appends: 1 });

  const expectDefer = (
    label: string,
    input: typeof baseInput,
    caps: Record<string, unknown>[],
    rounds: Record<string, unknown>[],
    reason: string,
  ) => {
    const spies = mkSpies(caps, rounds);
    assert.throws(
      () => claimReplacementLocked(input, spies.ports),
      (err: unknown) => err instanceof Defer && err.message === reason,
      label,
    );
    assert.deepEqual(spies.counts(), { locks: 0, appends: 0 }, label);
  };

  // TC-12: C7, C8, C9
  expectDefer(
    "C7 non-SHA base",
    { ...baseInput, base: "not-a-sha" },
    [capRow()],
    [],
    "cap replacement needs full SHAs",
  );
  expectDefer(
    "C7 short head",
    { ...baseInput, head: "short" },
    [capRow()],
    [],
    "cap replacement needs full SHAs",
  );
  expectDefer("C8 empty caps", baseInput, [], [], "unsupported cap history");
  expectDefer(
    "C8 trailing non-final-review",
    baseInput,
    [capRow(), { event: "review-cap", decision: "ask" }],
    [roundRow()],
    "unsupported cap history",
  );
  expectDefer(
    "C9 malformed trailing row",
    baseInput,
    [capRow(), { event: "review-cap", decision: "final-review", base: B }],
    [roundRow()],
    "malformed trailing review-cap row",
  );

  // TC-13: C2, C3, C4, C5, C6
  expectDefer(
    "C2 unknown result",
    baseInput,
    [capRow()],
    [roundRow({ result: "mystery" })],
    "unsupported round result",
  );
  expectDefer(
    "C3 non-map finding_classes",
    baseInput,
    [capRow()],
    [roundRow({ result: "findings", finding_classes: "security" })],
    "unsupported finding_classes",
  );
  expectDefer(
    "C3 unknown finding class",
    baseInput,
    [capRow()],
    [roundRow({ result: "findings", finding_classes: { bogus: 1 } })],
    "unsupported finding_classes",
  );
  expectDefer(
    "C3 zero finding count",
    baseInput,
    [capRow()],
    [roundRow({ result: "findings", finding_classes: { security: 0 } })],
    "unsupported finding_classes",
  );
  expectDefer(
    "C4 dirty final round",
    baseInput,
    [capRow()],
    [roundRow({ dirty: true })],
    "malformed final round shape",
  );
  expectDefer(
    "C4 delta_from final round",
    baseInput,
    [capRow()],
    [roundRow({ delta_from: H2 })],
    "malformed final round shape",
  );
  expectDefer(
    "C4 scoped final round",
    baseInput,
    [capRow()],
    [roundRow({ scope: "range-diff" })],
    "malformed final round shape",
  );
  expectDefer(
    "C5 regression verdict",
    baseInput,
    [capRow()],
    [roundRow({ result: "regression" })],
    "incomplete final round verdict",
  );
  expectDefer(
    "C5 blocking class",
    baseInput,
    [capRow()],
    [roundRow({ result: "findings", finding_classes: { security: 1 } })],
    "incomplete final round verdict",
  );
  expectDefer(
    "C5 unclassified findings",
    baseInput,
    [capRow()],
    [roundRow({ result: "findings" })],
    "incomplete final round verdict",
  );
  expectDefer(
    "C6 missing cap_decision",
    baseInput,
    [capRow()],
    [roundRow({ cap_decision: undefined })],
    "bad cap_decision",
  );

  // TC-14 (negative control): C1 pinned dynamic reason `bad ${k}` and C10 invalid worker_run key
  expectDefer(
    "C1 non-ASCII ctx.ref",
    { ...baseInput, ctx: { ...ctx(), ref: "PR-\u00e9" } },
    [capRow()],
    [roundRow()],
    "bad ctx",
  );
  expectDefer(
    "C10 empty worker_run key",
    { ...baseInput, claim: claim("sel-1", "   ") },
    [capRow()],
    [roundRow()],
    "invalid worker_run key",
  );
});
