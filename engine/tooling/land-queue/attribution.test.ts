import { strict as assert } from "node:assert";
import { test } from "node:test";

import { attributeFailure, planAttributedBisect, type PullFiles } from "./attribution.ts";
import { extractFailurePaths, type FailurePaths } from "./failure-paths.ts";

const evidence = (path: string): FailurePaths => ({
  primary: [path],
  secondary: [],
  ambiguous: false,
});
const pulls = (n: number): PullFiles[] =>
  Array.from({ length: n }, (_, i) => ({ number: i + 1, files: new Set([`file${i + 1}`]) }));

void test("replay 52653722642: #3037 is isolated from nine PRs", () => {
  const file = "engine/src/commands-routing/defer-write-checks.ts";
  const batch = [3020, 3087, 3059, 3037, 3043, 3052, 3064, 3062, 3040].map((number) => ({
    number,
    files: new Set(number === 3037 ? [file] : [`other/${number}`]),
  }));
  const paths = extractFailurePaths(
    [{ path: "src/commands-routing/defer-write-checks.ts", annotation_level: "failure" }],
    new Set([file]),
  );
  const plan = planAttributedBisect(paths, batch, 0);
  assert.equal(plan.reason, null);
  assert.deepEqual(
    plan.right.map((pull) => pull.number),
    [3037],
  );
  assert.equal(plan.left.length, 8);
});

void test("missing, overlapping, ambiguous, and all-suspect evidence falls back", () => {
  assert.equal(attributeFailure(evidence("missing"), pulls(3)).reason, "no-match");
  assert.equal(
    attributeFailure({ ...evidence("file1"), ambiguous: true }, pulls(3)).reason,
    "ambiguous",
  );
  assert.equal(
    attributeFailure(evidence("same"), [
      { number: 1, files: new Set(["same"]) },
      { number: 2, files: new Set(["same"]) },
    ]).reason,
    "ambiguous",
  );
  assert.equal(
    attributeFailure({ primary: ["file1", "file2"], secondary: [], ambiguous: false }, pulls(2))
      .reason,
    "all-suspect",
  );
});

void test("descendant closure follows chains regardless of batch order", () => {
  const batch = [
    { number: 3, files: new Set(["file3"]), parentNumbers: [2] },
    { number: 1, files: new Set(["file1"]) },
    { number: 4, files: new Set(["file4"]) },
    { number: 2, files: new Set(["file2"]), parentNumbers: [1] },
  ];
  const plan = planAttributedBisect(evidence("file1"), batch, 0);
  assert.equal(plan.reason, null);
  assert.deepEqual(
    plan.right.map((pull) => pull.number),
    [3, 1, 2],
  );
  assert.deepEqual(
    plan.left.map((pull) => pull.number),
    [4],
  );
  assert.equal(
    planAttributedBisect(
      evidence("file1"),
      batch.filter((pull) => pull.number !== 4),
      0,
    ).reason,
    "all-suspect",
  );
});

void test("every accepted split preserves the termination bound at every depth", () => {
  for (let depth = 0; depth <= 5; depth++) {
    for (let size = 2; size <= 32; size++) {
      for (let suspectCount = 1; suspectCount < size; suspectCount++) {
        const batch = pulls(size);
        const paths = {
          primary: batch.slice(0, suspectCount).map((p) => `file${p.number}`),
          secondary: [],
          ambiguous: false,
        };
        const plan = planAttributedBisect(paths, batch, depth);
        const fits = depth < 5 && Math.max(suspectCount, size - suspectCount) <= 2 ** (4 - depth);
        assert.equal(
          plan.reason,
          fits ? null : "depth-bound",
          `depth=${depth} size=${size} suspects=${suspectCount}`,
        );
        if (fits) assert.equal((plan.left?.length ?? 0) + (plan.right?.length ?? 0), size);
      }
    }
  }
  assert.equal(planAttributedBisect(evidence("file1"), pulls(10), 1).reason, "depth-bound");
  assert.throws(() => planAttributedBisect(evidence("file1"), pulls(2), -1), RangeError);
});

const touched = (...files: string[][]): PullFiles[] =>
  files.map((list, i) => ({ number: i + 1, files: new Set(list) }));
const suspectsOf = (paths: FailurePaths, batch: PullFiles[]) => {
  const plan = planAttributedBisect(paths, batch, 0);
  return plan.reason ?? plan.right.map((pull) => pull.number);
};

// Failure lines of run 52784110094, whose annotations only pointed at .github.
const REPLAY_LOG = [
  "2026-12-30T15:58:08Z ✔ deferred: select: --catalog stays deferred (9ms)",
  "2026-12-30T15:58:08Z ✖ deferred: escalate: --assets stays deferred (3.284102ms)",
  '  AssertionError [ERR_ASSERTION]: {"stderr":"usage: orch.py escalate [options]\\norch.py escalate: error: x"}',
  "2026-12-30T15:58:08Z test file failed: src/commands-routing/argv.process.test.ts (1)",
].join("\n");
const TEST_FILE = "engine/src/commands-routing/argv.process.test.ts";
const OTHERS = [
  "engine/tooling/land-queue/live.ts",
  "engine/tooling/run-tests.ts",
  "engine/src/commands/selection/surface.ts",
];
const replay = (culprit: string, ...extra: string[]) => {
  const [first = "", second = "", third = ""] = OTHERS;
  const tree = new Set([TEST_FILE, culprit, ...OTHERS, ...extra]);
  const paths = extractFailurePaths([], tree, REPLAY_LOG);
  return suspectsOf(paths, touched([first], [second], [culprit], [third, ...extra]));
};

void test("replay 52784110094: the module directory isolates #3269's real files", () => {
  assert.deepEqual(replay("engine/src/commands-routing/escalate.ts"), [3]);
});

void test("replay 52784110094: the subcommand isolates a handler outside the test directory", () => {
  assert.deepEqual(replay("engine/src/commands/escalate/handler.ts"), [3]);
  assert.deepEqual(replay("engine/src/commands-escalate/handler.ts"), [3]);
  assert.deepEqual(replay("skills/agent-orchestration/scripts/orch_escalate.py"), [3]);
  assert.equal(
    replay("engine/src/commands/escalate/handler.ts", "engine/src/commands-escalate/other.ts"),
    "ambiguous",
  );
});

void test("a module directory matches siblings and fails closed when shared", () => {
  const paths = evidence("engine/src/commands/board/foo.test.ts");
  const sibling = ["engine/src/commands/board/bar.ts"];
  assert.deepEqual(suspectsOf(paths, touched(["a"], sibling, ["b"])), [2]);
  assert.equal(
    suspectsOf(paths, touched(sibling, ["engine/src/commands/board/baz.ts"], ["b"])),
    "ambiguous",
  );
});

void test("generic directories attribute nothing", () => {
  for (const [failed, other] of [
    ["tests/test_foo.py", "tests/test_bar.py"],
    ["engine/src/cli.ts", "engine/src/daemon.ts"],
  ] as const)
    assert.equal(suspectsOf(evidence(failed), touched([other], ["b"])), "no-match");
});

void test("an exact file match wins over directory and command matches", () => {
  const file = "engine/src/commands/board/foo.ts";
  const paths = { ...evidence(file), commandHints: () => [["engine/src/commands/board/bar.ts"]] };
  assert.deepEqual(suspectsOf(paths, touched(["engine/src/commands/board/bar.ts"], [file])), [2]);
});

void test("an unrelated annotation does not hide the exact file named by the log", () => {
  const annotated = "engine/tooling/land-queue/live.ts";
  const source = "engine/src/commands-routing/escalate.ts";
  const paths = extractFailurePaths(
    [{ path: annotated, annotation_level: "failure" }],
    new Set([annotated, TEST_FILE, source]),
    REPLAY_LOG,
  );
  assert.deepEqual(suspectsOf(paths, touched([source], [TEST_FILE], ["b"])), [2]);
});

void test("a shared directory attributes nothing", () => {
  const paths = evidence("engine/src/supervision/fixtures/caps.json");
  const sibling = ["engine/src/supervision/fixtures/bench.ts"];
  assert.equal(suspectsOf(paths, touched(sibling, ["b"])), "no-match");
});

void test("a subdirectory of a shared directory attributes nothing", () => {
  const paths = evidence("engine/src/supervision/fixtures/fleet/fleet-0.json");
  const sibling = ["engine/src/supervision/fixtures/fleet/fleet-1.json"];
  assert.equal(suspectsOf(paths, touched(sibling, ["b"])), "no-match");
});
