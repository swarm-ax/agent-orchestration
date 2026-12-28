import assert from "node:assert/strict";
import { test } from "node:test";

import { admit, cascadeDescendants, parseLandHead } from "./admission.ts";
import { planBisect, resolveBisectProbe } from "./bisect.ts";
import { classifyFailure, formatFailureSummary } from "./classify.ts";
import { selectBatch } from "./planner.ts";
import { DEFAULT_CONFIG } from "./types.ts";
import type { BatchEntry, PullSnapshot, StepObservation } from "./types.ts";

const SHA = "a".repeat(40);
const marker = (sha: string) => `<!-- ao-land-head: ${sha} -->`;

function pull(number: number, overrides: Partial<PullSnapshot> = {}): PullSnapshot {
  return {
    number,
    title: `PR ${number}`,
    body: marker(SHA),
    state: "OPEN",
    isDraft: false,
    isFork: false,
    labels: ["land"],
    headSha: SHA,
    headRef: `branch-${number}`,
    baseRef: "main",
    unresolvedThreadCount: 0,
    requeueCount: 0,
    queuedAt: number,
    ...overrides,
  };
}

const on = (parent: number) => ({ baseRef: `branch-${parent}` });
const order = (pulls: PullSnapshot[]) =>
  selectBatch(admit(pulls).admitted).map((item) => item.pull.number);

void test("parses one well-formed land head marker and rejects the rest", () => {
  assert.equal(parseLandHead(`text\n${marker(SHA)}`), SHA);
  assert.equal(parseLandHead(marker(SHA) + marker(SHA)), SHA);
  for (const body of [
    "",
    marker(SHA.toUpperCase()),
    marker("abc"),
    `<!-- ao-land-head: ${SHA}`,
    marker(SHA) + marker("b".repeat(40)),
    marker(SHA) + marker("bad"),
  ])
    assert.equal(parseLandHead(body), undefined, body);
});

void test("ejects every inadmissible pull with its reason", () => {
  const cases: [Partial<PullSnapshot>, string][] = [
    [{ state: "CLOSED" }, "not-open"],
    [{ state: "MERGED" }, "not-open"],
    [{ isDraft: true }, "draft"],
    [{ isFork: true }, "fork"],
    [{ labels: [] }, "missing-land-label"],
    [{ labels: ["land", "Do-Not-Merge"] }, "hold-label"],
    [{ labels: ["land-urgent", "HOLD"] }, "hold-label"],
    [{ unresolvedThreadCount: 1 }, "unresolved-threads"],
    [{ unresolvedThreadCount: Number.NaN }, "unresolved-threads"],
    [{ body: "" }, "invalid-land-head"],
    [{ headSha: "b".repeat(40) }, "land-head-mismatch"],
    [{ requeueCount: -1 }, "invalid-requeue-count"],
    [{ requeueCount: 1.5 }, "invalid-requeue-count"],
    [{ requeueCount: 3 }, "max-requeues"],
    [{ baseRef: "gone" }, "unknown-base-branch"],
  ];
  for (const [overrides, reason] of cases)
    assert.deepEqual(admit([pull(1, overrides)]).ejected, [{ number: 1, reason }]);
  assert.equal(admit([pull(1, { requeueCount: 2 })]).admitted.length, 1);
});

void test("links ready stacks and makes children wait on unready parents", () => {
  const ready = admit([pull(2, on(1)), pull(1)]);
  assert.deepEqual(
    ready.admitted.map((item) => [item.pull.number, item.parent]),
    [
      [1, undefined],
      [2, 1],
    ],
  );
  const blocked = admit([pull(1, { labels: [] }), pull(2, on(1)), pull(3, on(2))]);
  assert.deepEqual(blocked.waiting, [
    { number: 2, reason: "waiting-for-base:#1" },
    { number: 3, reason: "waiting-for-base:#2" },
  ]);
  const fork = admit([pull(1, { isFork: true }), pull(2, on(1))]);
  assert.equal(fork.ejected.at(-1)?.reason, "unknown-base-branch");
  const twins = admit([pull(1), pull(2, { headRef: "branch-1" }), pull(3, on(1))]);
  assert.deepEqual(twins.ejected, [{ number: 3, reason: "ambiguous-base-branch" }]);
});

void test("ejects cyclic stacks without looping", () => {
  const result = admit([pull(1, on(2)), pull(2, on(1)), pull(3, on(1))]);
  assert.deepEqual(result.ejected, [
    { number: 1, reason: "base-branch-cycle" },
    { number: 2, reason: "base-branch-cycle" },
    { number: 3, reason: "ancestor-ejected:#1" },
  ]);
  assert.deepEqual(result.waiting, []);
});

void test("ejects every queued pull stacked above a cycle", () => {
  const result = admit([pull(1, on(2)), pull(2, on(1)), pull(3, on(2)), pull(4, on(3))]);
  assert.deepEqual(result.ejected.slice(2), [
    { number: 3, reason: "ancestor-ejected:#2" },
    { number: 4, reason: "ancestor-ejected:#2" },
  ]);
  assert.deepEqual([result.admitted, result.waiting], [[], []]);
});

void test("cascades to transitive descendants deterministically", () => {
  const pulls = [pull(4, on(2)), pull(3, on(1)), pull(2, on(1)), pull(1), pull(5)];
  assert.deepEqual(cascadeDescendants([1], pulls), [
    { number: 2, ancestor: 1 },
    { number: 3, ancestor: 1 },
    { number: 4, ancestor: 1 },
  ]);
});

void test("orders urgent stacks first, then FIFO, keeping base before child", () => {
  assert.deepEqual(order([pull(3, { queuedAt: 1 }), pull(2, { queuedAt: 1 }), pull(1)]), [1, 2, 3]);
  assert.deepEqual(order([pull(1), pull(2, { ...on(3), queuedAt: 0 }), pull(3)]), [3, 2, 1]);
  const urgent = [pull(1), pull(2), pull(3), pull(4, { ...on(3), labels: ["Land-Urgent"] })];
  assert.deepEqual(order(urgent), [3, 4, 1]);
});

void test("caps batches without splitting a stack unless it exceeds the cap", () => {
  const singles = Array.from({ length: 9 }, (_, index) => pull(index + 1));
  const stack = [pull(10), pull(11, on(10))];
  assert.deepEqual(order([...singles, ...stack]), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  const tall = Array.from({ length: 12 }, (_, index) =>
    pull(index + 1, index === 0 ? {} : on(index)),
  );
  assert.deepEqual(order(tall), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(DEFAULT_CONFIG.urgentMaxBatch, 3);
});

const suite = (extra: Partial<StepObservation> = {}): StepObservation => ({
  role: "suite",
  conclusion: "failure",
  ...extra,
});
const decide = (steps: StepObservation[], batchSize = 3, infraRetries = 0) =>
  classifyFailure({ steps, batchSize, infraRetries, nowMs: 1000 });

void test("applies failure precedence and never blames pulls for infrastructure", () => {
  const infra = suite({ infrastructure: true, exitCode: 137 });
  const oom = suite({ exitCode: 137 });
  const flaky = suite({ failedTests: ["t"], intermittentTests: ["t"] });
  const retry = (failureClass: string) => ({ action: "retry-failed-jobs", failureClass });
  assert.deepEqual(decide([flaky, oom, infra]), retry("infrastructure"));
  assert.deepEqual(decide([flaky, oom]), retry("environment"));
  assert.deepEqual(decide([flaky]), retry("intermittent-test"));
  assert.deepEqual(decide([suite({ conclusion: "cancelled" })]), retry("infrastructure"));
  assert.deepEqual(decide([oom], 1, 1), {
    action: "backoff",
    failureClass: "environment",
    notBeforeMs: 301_000,
  });
  const defect = { action: "bisect", failureClass: "functional-defect" };
  assert.deepEqual(decide([infra, suite()]), defect);
  assert.deepEqual(decide([suite({ exitCode: 137, failedTests: ["real"] })]), defect);
  assert.deepEqual(decide([flaky], 3, 1), defect);
  assert.equal(decide([suite()], 1).action, "eject");
});

void test("preserves a passing verdict only when every suite succeeded", () => {
  const upload: StepObservation = { role: "artifact-upload", conclusion: "failure" };
  const passed = suite({ conclusion: "success" });
  assert.deepEqual(decide([passed, upload]), { action: "pass" });
  assert.equal(decide([passed, suite({ conclusion: "skipped" })]).action, "retry-failed-jobs");
  assert.equal(decide([upload]).action, "retry-failed-jobs");
});

void test("redacts local paths and deduplicates the failure summary", () => {
  const summary = formatFailureSummary({
    pr: 7,
    headSha: SHA,
    requestId: "r1",
    lines: [
      "at /home/runner/work/x.ts:3",
      "at /home/other/y.ts:9",
      "(file:///tmp/a) /github/workspace/b",
      "see docs/home/page",
    ],
    jobUrl: "https://example.test/job/1",
  });
  assert.equal(summary.dedupeKey, `7:${SHA}:r1`);
  assert.equal(
    summary.body,
    [
      `<!-- ao-land-failure: 7:${SHA}:r1 -->`,
      "at <path>",
      "(file://<path>) <path>",
      "see docs/home/page",
      "Job: https://example.test/job/1",
    ].join("\n"),
  );
});

const entries = (count: number): BatchEntry[] =>
  Array.from({ length: count }, (_, index) => ({
    number: index + 1,
    headSha: SHA,
    commitSha: `M${index + 1}`,
  }));

function probe(count: number) {
  const step = planBisect(entries(count), 0);
  assert.equal(step.kind, "probe");
  return step;
}

void test("bisects prefixes within the depth limit", () => {
  assert.equal(planBisect(entries(1), 0).kind, "eject-single");
  assert.equal(planBisect(entries(4), 4).kind, "depth-exceeded");
  assert.equal(probe(5).probeCommitSha, "M2");
  assert.deepEqual(resolveBisectProbe(probe(5), true, []), {
    kind: "land-prefix-and-bisect-suffix",
    landCommitSha: "M2",
    landed: entries(2),
    nextEntries: entries(5).slice(2),
    nextDepth: 1,
  });
  assert.deepEqual(resolveBisectProbe(probe(4), false, []), {
    kind: "bisect-prefix-keep-suffix",
    nextEntries: entries(2),
    keptInQueue: entries(4).slice(2),
    culprit: undefined,
    cascaded: [],
    nextDepth: 1,
  });
});

void test("names a single failing prefix and drops its stacked descendants", () => {
  const outcome = resolveBisectProbe(probe(3), false, [pull(1), pull(2, on(1)), pull(3)]);
  assert.deepEqual(outcome, {
    kind: "bisect-prefix-keep-suffix",
    nextEntries: entries(1),
    keptInQueue: entries(3).slice(2),
    culprit: 1,
    cascaded: [{ number: 2, ancestor: 1 }],
    nextDepth: 1,
  });
});
