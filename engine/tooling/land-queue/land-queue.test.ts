import assert from "node:assert/strict";
import { test } from "node:test";

import { admit, cascadeDescendants, parseLandHead } from "./admission.ts";
import { canBisectInParallel, planBisect, resolveBisectProbe } from "./bisect.ts";
import { classifyFailure, formatFailureSummary } from "./classify.ts";
import { selectBatch } from "./planner.ts";
import { canAttach } from "./probes.ts";
import type { ProbingWal } from "./state.ts";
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
      [2, 1],
      [1, undefined],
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
  assert.deepEqual(order(urgent), [3, 4]);
});

void test("isolates urgent units into urgent-only batches", () => {
  const urgent = { labels: ["land-urgent"] };
  // 1 urgent PR + 7 normal PRs (urgentMaxBatch = 8) -> only the 1 urgent PR
  const oneUrgent = [...Array.from({ length: 7 }, (_, index) => pull(index + 1)), pull(10, urgent)];
  assert.deepEqual(order(oneUrgent), [10]);

  // 2 urgent PRs + 5 normal PRs -> only the 2 urgent PRs in age/number order
  const twoUrgent = [
    ...Array.from({ length: 5 }, (_, index) => pull(index + 1)),
    pull(20, { ...urgent, queuedAt: 2 }),
    pull(10, { ...urgent, queuedAt: 1 }),
  ];
  assert.deepEqual(order(twoUrgent), [10, 20]);
  const twoUrgentSameAge = [
    ...Array.from({ length: 5 }, (_, index) => pull(index + 1)),
    pull(20, { ...urgent, queuedAt: 2 }),
    pull(10, { ...urgent, queuedAt: 2 }),
  ];
  assert.deepEqual(order(twoUrgentSameAge), [10, 20]);

  // More urgent PRs than urgentMaxBatch -> capped at urgentMaxBatch, still urgent-only
  const overUrgentCap = [
    pull(1),
    ...Array.from({ length: DEFAULT_CONFIG.urgentMaxBatch + 3 }, (_, index) =>
      pull(10 + index, urgent),
    ),
  ];
  assert.deepEqual(
    order(overUrgentCap),
    Array.from({ length: DEFAULT_CONFIG.urgentMaxBatch }, (_, index) => 10 + index),
  );

  // Urgent child stacked on a normal parent + unrelated normal PR -> [normalParent, urgentChild]
  const stacked = [pull(1), pull(2), pull(3, { ...on(2), ...urgent })];
  assert.deepEqual(order(stacked), [2, 3]);

  // Zero urgent PRs -> existing normal batching behavior up to maxBatch unchanged
  const normalOnly = Array.from({ length: DEFAULT_CONFIG.maxBatch + 2 }, (_, index) =>
    pull(index + 1),
  );
  assert.deepEqual(
    order(normalOnly),
    Array.from({ length: DEFAULT_CONFIG.maxBatch }, (_, index) => index + 1),
  );

  // F2: normal descendants and normal siblings are excluded from urgent batches
  assert.deepEqual(order([pull(5, urgent), pull(6, on(5)), pull(8, on(6))]), [5]);
  assert.deepEqual(order([pull(1), pull(2, { ...on(1), ...urgent }), pull(3, on(1))]), [1, 2]);
  assert.deepEqual(order([pull(1), pull(2, on(1)), pull(3, { ...on(2), ...urgent })]), [1, 2, 3]);
});

void test("caps batches without splitting a stack unless it exceeds the cap", () => {
  assert.equal(DEFAULT_CONFIG.maxBatch, 10);
  assert.equal(DEFAULT_CONFIG.urgentMaxBatch, 8);
  const singles = Array.from({ length: 9 }, (_, index) => pull(index + 1));
  const stack = [pull(10), pull(11, on(10))];
  assert.deepEqual(
    order([...singles, ...stack]),
    Array.from({ length: 9 }, (_, index) => index + 1),
  );
  const tall = Array.from({ length: 18 }, (_, index) =>
    pull(index + 1, index === 0 ? {} : on(index)),
  );
  assert.deepEqual(
    order(tall),
    Array.from({ length: 10 }, (_, index) => index + 1),
  );
});

void test("skips an oversized stack without splitting it and fills remaining slots with later singles", () => {
  const config = { ...DEFAULT_CONFIG, maxBatch: 4 };
  const pulls = [pull(1), pull(2), pull(3), pull(4), pull(5, on(4)), pull(6)];
  const selected = selectBatch(admit(pulls, config).admitted, config).map(
    (item) => item.pull.number,
  );
  assert.deepEqual(selected, [1, 2, 3, 6]);
});

const suite = (extra: Partial<StepObservation> = {}): StepObservation => ({
  suite: "validate",
  role: "suite",
  conclusion: "failure",
  ...extra,
});
const green = ["validate", "typescript-unit", "typescript", "native-engine"].map((name) =>
  suite({ suite: name, conclusion: "success" }),
);
const decide = (steps: StepObservation[], batchSize = 3, infraRetries = 0) =>
  classifyFailure({ steps: [...steps, ...green], batchSize, infraRetries, nowMs: 1000 });
const sample = (steps: StepObservation[]) =>
  classifyFailure({ steps, batchSize: 3, infraRetries: 0, nowMs: 1000 });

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
  assert.deepEqual(decide([infra, suite()]), retry("infrastructure"));
  assert.deepEqual(decide([suite(), oom]), retry("environment"));
  const flakyExit = suite({ exitCode: 137, intermittentTests: ["foo.test.ts"] });
  assert.deepEqual(decide([flakyExit]), retry("intermittent-test"));
  assert.deepEqual(decide([suite(), flaky]), retry("intermittent-test"));
  assert.deepEqual(decide([suite({ exitCode: 137, failedTests: ["real"] })]), defect);
  assert.deepEqual(decide([flaky], 3, 1), defect);
  assert.equal(decide([suite()], 1).action, "eject");
});

void test("treats a timeout without named failing tests as environment", () => {
  const hung = suite({ conclusion: "timed_out" });
  const retry = (failureClass: string) => ({ action: "retry-failed-jobs", failureClass });
  assert.deepEqual(decide([hung]), retry("environment"));
  assert.deepEqual(decide([hung], 3, 1), {
    action: "backoff",
    failureClass: "environment",
    notBeforeMs: 301_000,
  });
  assert.deepEqual(decide([{ ...hung, failedTests: ["real"] }]), {
    action: "bisect",
    failureClass: "functional-defect",
  });
  assert.deepEqual(decide([{ ...hung, infrastructure: true }]), retry("infrastructure"));
});

void test("passes only when every required suite is present and green", () => {
  const upload = suite({ role: "artifact-upload" });
  assert.deepEqual(sample([...green, upload]), { action: "pass" });
  const infrastructure = { action: "retry-failed-jobs", failureClass: "infrastructure" };
  assert.deepEqual(sample(green.slice(0, 1)), infrastructure);
  assert.deepEqual(sample([...green.slice(1, 2), suite()]), infrastructure);
  assert.deepEqual(sample([...green, suite({ conclusion: "skipped" })]), infrastructure);
  assert.deepEqual(sample([upload]), infrastructure);
  const only = { steps: green.slice(0, 1), requiredSuites: ["validate"] };
  assert.deepEqual(classifyFailure({ ...only, batchSize: 1, infraRetries: 0, nowMs: 0 }), {
    action: "pass",
  });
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
  assert.equal(planBisect(entries(4), 5).kind, "depth-exceeded");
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

void test("redacts quoted paths containing spaces", () => {
  const lines = [
    'Error at "/home/automation/my workspace/secret file.ts": failed',
    "open '/Users/me/my workspace/secret file.ts'",
    String.raw`open "C:\Users\me\my workspace\secret file.ts" and C:\temp\x`,
  ];
  const input = { pr: 1, headSha: SHA, requestId: "r", jobUrl: "u" };
  const { body } = formatFailureSummary({ ...input, lines });
  assert.doesNotMatch(body, /workspace|secret|file\.ts|temp/u);
  assert.match(body, /Error at "<path>": failed/u);
});

void test("redacts forward-slash drive and UNC paths but keeps URLs", () => {
  const url = "https://github.com/swarm-ax/agent-orchestration/actions/runs/123";
  const lines = [
    'open "C:/Agent Work/private file.ts" failed',
    "at C:/foo/bar.ts",
    'open "file:///C:/Agent Work/private file.ts"',
    String.raw`open "\\corp-host\share\dir with space\secret.ts"`,
    'open "//corp-host/share/dir with space/secret.ts"',
    String.raw`at \\corp-host\share\secret.ts`,
    "at //corp-host/share/secret.ts",
    `see ${url}`,
    `see "${url}" // trailing note`,
  ];
  const input = { pr: 1, headSha: SHA, requestId: "r", jobUrl: "u" };
  const { body } = formatFailureSummary({ ...input, lines });
  assert.doesNotMatch(body, /Agent Work|Work|private|foo|bar\.ts|corp-host|share|space|secret/u);
  assert.match(body, /^open "<path>" failed$/mu);
  assert.ok(body.includes(`\nsee ${url}\n`));
  assert.ok(body.includes(`\nsee "${url}" // trailing note\n`));
});

const redacted = (...lines: string[]) => {
  const input = { pr: 1, headSha: SHA, requestId: "r", jobUrl: "u" };
  return formatFailureSummary({ ...input, lines })
    .body.split("\n")
    .slice(1, -1);
};

void test("redacts any rooted local path", () => {
  const lines = [
    'open "/opt/agent/secret work/file.ts" failed',
    "cannot read /opt/app/config.yaml",
    "key=/mnt/data/private.key",
    "at load (/srv/secret/app.js:1:2)",
    'open "/My Secret/private.ts"',
    "open /usr/private/app/(secret)/[private].ts",
    "open '/home/o'private/secret.ts'",
    "PATH=/usr/bin:/Volumes/private/bin",
    "at file://corp-host/share/secret.ts",
    'stat "file://corp-host/share/secret work/a.ts"',
    "from file:///C:/private/secret.ts",
    "\u001b[31m/home/private/secret.ts\u001b[0m",
    "\u001b[1;31mC:\\private\\secret.ts\u001b[0m",
    String.raw`Error\n/home/private/secret.ts`,
    "db sqlite:////home/private/app.db",
    "sock unix:///var/private/x.sock",
    'cat "/C:/private dir/secret.ts"',
  ];
  assert.deepEqual(redacted(...lines), [
    'open "<path>" failed',
    "cannot read <path>",
    "key=<path>",
    "at load (<path>)",
    'open "<path>"',
    "open <path>",
    "open '<path>'",
    "PATH=<path>",
    "at file://<path>",
    'stat "<path>"',
    "from file://<path>",
    "\u001b[31m<path>\u001b[0m",
    "\u001b[1;31m<path>\u001b[0m",
    String.raw`Error\n<path>`,
    "db sqlite://<path>",
    "sock unix://<path>",
    'cat "<path>"',
  ]);
});

void test("never alters an http URL, even one carrying path-like text", () => {
  const urls = [
    "https://github.com/swarm-ax/agent-orchestration/actions/runs/1?q=/tmp/x&win=C:/secret",
    "HTTP://example.com/a_(b)?w=C:/secret",
    "https://[::1]:8080/x?w=C:/secret&u=//host/share",
    "https://example.com/it's?w=C:/secret",
    "https://example.com/search?q='/tmp/x'",
    "https://example.com/r/https://example.com/tmp/x",
    String.raw`https:\/\/example.com\/opt\/x`,
  ];
  const lines = urls.flatMap((url) => [url, `see "${url}"`, `(${url})`, `//${url}`]);
  assert.deepEqual(redacted(...lines), [...new Set(lines)]);
  assert.deepEqual(
    redacted(
      "see https://example.com/a/b?q=/opt/z and /mnt/leak.txt",
      "'/mnt/leak.txt https://example.com/a?q=/opt/z'",
      "/mnt/leak.txt,https://example.com/a?q=/opt/z",
      "[run](https://example.com/a)(/mnt/leak.txt)",
      "docs/home/page ./src/a/b ../x/y/z and/or 12/05/2026 // note ssh://host/opt/x",
      'run "/deploy https://example.com/a/b" from /https://example.com/c',
      "{url:'https://example.com/a',path:'/mnt/leak.txt'}",
    ),
    [
      "see https://example.com/a/b?q=/opt/z and <path>",
      "'<path> https://example.com/a?q=/opt/z'",
      "<path>https://example.com/a?q=/opt/z",
      "[run](https://example.com/a)(<path>)",
      "docs/home/page ./src/a/b ../x/y/z and/or 12/05/2026 // note ssh://host/opt/x",
      'run "/deploy https://example.com/a/b" from /https://example.com/c',
      "{url:'https://example.com/a',path:'<path>'}",
    ],
  );
});

void test("rejects invalid numeric caps and counters instead of disabling them", () => {
  const invalid = [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5];
  for (const value of [...invalid, 0]) {
    for (const key of ["maxBatch", "urgentMaxBatch", "maxRequeues"] as const) {
      const config = { ...DEFAULT_CONFIG, [key]: value };
      const run = () => selectBatch(admit([pull(1)], config).admitted, config);
      assert.throws(run, new RegExp(`invalid ${key}`, "u"));
    }
    assert.throws(() => planBisect(entries(4), 0, value), /invalid maxBisectDepth/u);
    const failure = { steps: [suite()], batchSize: value, infraRetries: 0, nowMs: 0 };
    assert.throws(() => classifyFailure(failure), /invalid batchSize/u);
  }
  for (const value of invalid) {
    const failure = { steps: [suite()], batchSize: 2, infraRetries: 0, nowMs: 0 };
    for (const key of ["infraRetries", "maxInfraRetries"] as const)
      assert.throws(() => classifyFailure({ ...failure, [key]: value }), RangeError);
    assert.throws(() => planBisect(entries(4), value), /invalid depth/u);
  }
  assert.throws(() => admit([], { ...DEFAULT_CONFIG, maxRequeues: 0 }), RangeError);
});

void test("keeps a fitting stack whole when only its base is urgent", () => {
  const urgent = { labels: ["land-urgent"] };
  const pulls = [
    pull(10, urgent),
    pull(11, on(10)),
    ...Array.from({ length: DEFAULT_CONFIG.urgentMaxBatch - 1 }, (_, i) => pull(12 + i, urgent)),
  ];
  assert.deepEqual(order(pulls), [
    10,
    ...Array.from({ length: DEFAULT_CONFIG.urgentMaxBatch - 1 }, (_, i) => 12 + i),
  ]);
  // Bisect/subset probe replans disable urgent isolation so requested mixed subsets stay intact.
  const admitted = admit(pulls).admitted;
  const full = selectBatch(admitted, DEFAULT_CONFIG, { isolateUrgent: false });
  assert.deepEqual(
    full.map((item) => item.pull.number),
    Array.from({ length: DEFAULT_CONFIG.urgentMaxBatch }, (_, i) => 10 + i),
  );
  const mixed = admit([pull(7, { ...urgent, queuedAt: 1 }), pull(1, { queuedAt: 2 })]).admitted;
  assert.deepEqual(
    selectBatch(mixed, DEFAULT_CONFIG, { isolateUrgent: false }).map((item) => item.pull.number),
    [7, 1],
  );
});

void test("ejects duplicated snapshots and their stacks", () => {
  const result = admit([pull(10, { labels: ["land", "hold"] }), pull(10), pull(11, on(10))]);
  assert.deepEqual(result.ejected, [
    { number: 10, reason: "duplicate-pull-snapshot" },
    { number: 11, reason: "ancestor-ejected:#10" },
  ]);
  assert.deepEqual([result.admitted, result.waiting], [[], []]);
});

void test("orders unparseable queue times last regardless of input order", () => {
  const nan = { queuedAt: Number.NaN };
  const pulls = [pull(3, nan), pull(2, nan), pull(9, { queuedAt: 5 })];
  assert.deepEqual(order(pulls), [9, 2, 3]);
  assert.deepEqual(order(pulls.toReversed()), [9, 2, 3]);
});

void test("rejects an invalid requeue cap instead of disabling it", () => {
  for (const maxRequeues of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
    const config = { ...DEFAULT_CONFIG, maxRequeues };
    assert.throws(() => admit([pull(1, { requeueCount: 3 })], config), /invalid maxRequeues/u);
  }
});

void test("reports an empty bisection batch", () => {
  assert.deepEqual(planBisect([], 0), { kind: "empty-batch" });
});

void test("bisects in parallel only when no suffix pull is stacked on the prefix", () => {
  const split = (pulls: PullSnapshot[], mid = 2) => {
    const all = entries(4);
    return canBisectInParallel(all.slice(0, mid), all.slice(mid), pulls);
  };
  assert.equal(split([pull(1), pull(2), pull(3), pull(4)]), true);
  assert.equal(split([pull(1), pull(2, on(1)), pull(3), pull(4, on(3))]), true);
  assert.equal(split([pull(1), pull(2), pull(3, on(2)), pull(4)]), false);
  const through = [pull(1), pull(2), pull(9, { ...on(1), labels: [] }), pull(3), pull(4, on(9))];
  assert.equal(split(through), false);
  assert.equal(split([pull(1)], 0), false);
  assert.equal(split([pull(1)], 4), false);
  const trunk = pull(3, { baseRef: "trunk" });
  assert.equal(canBisectInParallel(entries(2), entries(4).slice(2), [trunk], "trunk"), true);
});

void test("a probe attaches only beside a disjoint probe on the other lane and the same base", () => {
  const pulls = [{ number: 1, headSha: SHA, originalBase: "main", retargeted: false }];
  const shas = { baseSha: SHA, candidateSha: SHA, attempt: 1, infraRetries: 0 };
  const slot = { lane: 0 as const, batchId: "b1", tempBranch: "land/batch-b1", ...shas, pulls };
  const wal: ProbingWal = { version: 2, probes: [slot], requeueCounts: {}, updatedAt: 1 };
  const next = { lane: 1 as const, baseSha: SHA, prNumbers: [2] };
  assert.equal(canAttach(wal, next), true);
  assert.equal(canAttach(null, next), true);
  assert.equal(canAttach(wal, { ...next, lane: 0 }), false);
  assert.equal(canAttach(wal, { ...next, baseSha: "b".repeat(40) }), false);
  assert.equal(canAttach(wal, { ...next, prNumbers: [2, 1] }), false);
});
