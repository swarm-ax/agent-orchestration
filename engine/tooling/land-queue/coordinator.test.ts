import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { createActions, type Job } from "./actions.ts";
import { parseCommand, sharedSteps } from "./coordinator.ts";
import { finalizeFailedBatch } from "./judge.ts";
import type { ActiveWal } from "./state.ts";

const SHA = "c".repeat(40);
const NONE = { validate: "", "typescript-unit": "", typescript: "", "native-engine": "" };

void test("parses the workflow command lines", () => {
  const empty = ["plan", "--mode=shadow", "--batch-id=", "--pr-numbers=", "--bisect-depth=0"];
  assert.deepEqual(parseCommand(empty, 9, "2"), {
    command: "plan",
    runId: 9,
    runAttempt: 2,
    lane: 0,
    batchId: "9-2",
    prNumbers: [],
    bisectDepth: 0,
    candidateSha: "",
    expectedBaseSha: "",
    expectedProbeTree: "",
    results: NONE,
  });
  const pins = [`--expected-base-sha=${SHA}`, `--expected-probe-tree=${"d".repeat(40)}`];
  const pinned = parseCommand([...empty, ...pins], 9, "2");
  assert.deepEqual([pinned.expectedBaseSha, pinned.expectedProbeTree], [SHA, "d".repeat(40)]);
  const results = [
    "--validate=success",
    "--typescript-unit=success",
    "--typescript=failure",
    "--native-engine=cancelled",
  ];
  const args = ["--mode=shadow", "--batch-id=s1", "--pr-numbers=101, 102", "--bisect-depth=1"];
  const finalize = ["finalize", ...args, `--candidate-sha=${SHA}`];
  assert.deepEqual(parseCommand([...finalize, ...results], 9, "1"), {
    command: "finalize",
    runId: 9,
    runAttempt: 1,
    lane: 0,
    batchId: "s1",
    prNumbers: [101, 102],
    bisectDepth: 1,
    candidateSha: SHA,
    expectedBaseSha: "",
    expectedProbeTree: "",
    results: {
      validate: "success",
      "typescript-unit": "success",
      typescript: "failure",
      "native-engine": "cancelled",
    },
  });
  assert.equal(parseCommand([...empty, "--lane=1"], 9, "2").lane, 1);
  assert.equal(parseCommand([...empty, "--bisect-depth=5"], 9, "2").bisectDepth, 5);
  assert.throws(() => parseCommand([...finalize, ...results.slice(1)], 9, "1"), /validate/u);
  assert.throws(() => parseCommand(["finalize", ...args, ...results], 9, "1"), /candidate-sha/u);
});

void test("transitional legacy finalize omits --typescript-unit while explicit flags fail closed", async () => {
  const base = ["finalize", "--mode=live", "--batch-id=s1", `--candidate-sha=${SHA}`];
  const three = ["--validate=success", "--typescript=success", "--native-engine=success"];
  const legacy = parseCommand([...base, ...three], 9, "1", "live");
  assert.deepEqual(legacy.results, {
    validate: "success",
    typescript: "success",
    "native-engine": "success",
  });
  const deps = {
    now: () => 0,
    actions: { run: () => Promise.resolve(undefined), badJobs: () => Promise.resolve([]) },
  };
  assert.deepEqual((await sharedSteps.judge(deps, wal, legacy)).decision, { action: "pass" });
  for (const invalid of ["", "bogus"]) {
    assert.throws(
      () => parseCommand([...base, ...three, `--typescript-unit=${invalid}`], 9, "1", "live"),
      /typescript-unit/u,
    );
  }
  for (const nonSuccess of ["skipped", "cancelled"]) {
    const parsed = parseCommand(
      [...base, ...three, `--typescript-unit=${nonSuccess}`],
      9,
      "1",
      "live",
    );
    assert.notEqual((await sharedSteps.judge(deps, wal, parsed)).decision.action, "pass");
  }
});

void test("early verdicts accept only the named failed suite, including engine-build", () => {
  const command = ["finalize", "--mode=shadow", `--candidate-sha=${SHA}`];
  for (const suite of [
    "validate",
    "typescript-unit",
    "typescript",
    "native-engine",
    "engine-build",
  ]) {
    const parsed = parseCommand([...command, `--failed-suite=${suite}`], 9, "1");
    assert.deepEqual(parsed.results, { [suite]: "failure" });
    assert.equal(parsed.failedSuite, suite);
  }
  assert.throws(() => parseCommand([...command, "--failed-suite=judge"], 9, "1"), /failed-suite/u);
  assert.throws(
    () => parseCommand(["plan", "--mode=shadow", "--failed-suite=validate"], 9, "1"),
    /failed-suite/u,
  );
  assert.throws(
    () => parseCommand([...command, "--failed-suite=engine-build", "--validate=success"], 9, "1"),
    /validate/u,
  );
  assert.throws(
    () => parseCommand([...command, "--failed-suite=validate", "--preflight=success"], 9, "1"),
    /preflight/u,
  );
});

const early = (suite = "engine-build", attempt = "1") =>
  parseCommand(
    [
      "finalize",
      "--mode=shadow",
      "--batch-id=queue",
      `--candidate-sha=${SHA}`,
      `--failed-suite=${suite}`,
    ],
    9,
    attempt,
  );
const wal: ActiveWal = {
  version: 1,
  batchId: "queue",
  baseSha: "d".repeat(40),
  candidateSha: SHA,
  tempBranch: "land/batch-queue",
  validationRunId: 9,
  attempt: 1,
  infraRetries: 0,
  updatedAt: 0,
  requeueCounts: {},
  pulls: [
    { number: 1, headSha: "a".repeat(40), originalBase: "main", retargeted: false },
    { number: 2, headSha: "b".repeat(40), originalBase: "main", retargeted: false },
  ],
};

void test("an early verdict judges the failed engine build without blaming other jobs", async () => {
  const job: Job = {
    name: "engine-build / build (darwin-arm64)",
    conclusion: "failure",
    html_url: "https://github.test/engine-build",
    steps: [{ name: "Build the targets of this leg", conclusion: "failure" }],
    notes: [],
    annotationsUnavailable: false,
  };
  const other: Job = {
    ...job,
    name: "validate / validate",
    conclusion: "cancelled",
    html_url: "https://github.test/validate",
    steps: [],
    annotationsUnavailable: true,
  };
  const decide = (jobs: Job[]) =>
    sharedSteps.judge(
      {
        now: () => 0,
        actions: { run: () => Promise.resolve(undefined), badJobs: () => Promise.resolve(jobs) },
      },
      wal,
      early(),
    );

  const failed = await decide([other, job]);
  assert.deepEqual(failed.decision, { action: "bisect", failureClass: "functional-defect" });
  assert.deepEqual(failed.failed, [
    "- engine-build / build (darwin-arm64): Build the targets of this leg",
  ]);
  assert.equal(failed.jobUrl, job.html_url);
  assert.deepEqual(failed.jobs, [job]);
  for (const evidence of [[other], [{ ...job, notes: ["The runner lost communication."] }]]) {
    assert.deepEqual((await decide(evidence)).decision, {
      action: "retry-failed-jobs",
      failureClass: "infrastructure",
    });
  }
});

void test("only the current unjudged batch can commit a verdict before cancellation", async () => {
  const first = early();
  const second = early("typescript");
  const { failedSuite: _suite, ...full } = first;
  const defect = (name: string, step = "Run check"): Job => ({
    name,
    conclusion: "failure",
    html_url: "https://github.test/job",
    steps: [{ name: step, conclusion: "failure" }],
    notes: [],
    annotationsUnavailable: false,
  });
  const depsOf = (jobs: Job[]) => ({
    now: () => 0,
    actions: { run: () => Promise.resolve(undefined), badJobs: () => Promise.resolve(jobs) },
  });
  const defectDeps = depsOf([
    defect("engine-build / build", "Build the targets of this leg"),
    defect("typescript / check"),
  ]);
  const error = new Error("could not persist verdict");
  const judge = () => Promise.resolve(["recorded verdict"]);
  const never = () => assert.fail("duplicate verdict");
  await assert.rejects(
    finalizeFailedBatch(wal, first, "land/batch-", defectDeps, () => Promise.reject(error)),
    error,
  );
  assert.deepEqual(await finalizeFailedBatch(wal, first, "land/batch-", defectDeps, judge), {
    lines: ["recorded verdict"],
    cancel: true,
    handled: true,
  });
  const noSiblings = {
    ...defectDeps,
    actions: { ...defectDeps.actions, hasActiveSiblings: () => Promise.resolve(false) },
  };
  assert.deepEqual(await finalizeFailedBatch(wal, first, "land/batch-", noSiblings, judge), {
    lines: ["recorded verdict"],
    cancel: false,
    handled: true,
  });
  assert.deepEqual(await finalizeFailedBatch(wal, full, "land/batch-", defectDeps, judge), {
    lines: ["recorded verdict"],
    cancel: false,
    handled: true,
  });
  for (const state of [null, { ...wal, validationRunId: 10 }, { ...wal, infraRetries: 1 }]) {
    for (const input of [first, second, full]) {
      const outcome = await finalizeFailedBatch(state, input, "land/batch-", defectDeps, never);
      assert.equal(outcome.cancel, false);
      assert.equal(outcome.handled, true);
    }
  }
  const retry = { ...wal, infraRetries: 1 };
  assert.deepEqual(
    await finalizeFailedBatch(retry, early("typescript", "2"), "land/batch-", defectDeps, judge),
    { lines: ["recorded verdict"], cancel: true, handled: true },
  );
  const backoff = { ...retry, notBeforeMs: 1 };
  const alreadyBackoff = await finalizeFailedBatch(
    backoff,
    early("typescript", "2"),
    "land/batch-",
    defectDeps,
    never,
  );
  assert.equal(alreadyBackoff.cancel, false);
  assert.equal(alreadyBackoff.handled, true);
  const manualRerun = await finalizeFailedBatch(
    retry,
    early("typescript", "3"),
    "land/batch-",
    defectDeps,
    never,
  );
  assert.equal(manualRerun.cancel, false);
  assert.equal(manualRerun.handled, false);
  const exit137 = {
    ...defect("typescript / check"),
    notes: ["Process completed with exit code 137."],
  };
  const lost = { ...defect("typescript / check"), notes: ["The runner lost communication."] };
  for (const [state, input, jobs] of [
    [wal, second, [exit137]],
    [wal, second, [lost]],
    [retry, early("typescript", "2"), [exit137]],
  ] as const) {
    const outcome = await finalizeFailedBatch(
      state,
      input,
      "land/batch-",
      depsOf([...jobs]),
      never,
    );
    assert.equal(outcome.cancel, false);
    assert.equal(outcome.handled, false);
    assert.match(outcome.lines[0] ?? "", /deferring to the final judge/u);
  }
});

void test("rejects every mode but shadow and every unsafe input", () => {
  const plan = (...args: string[]) => ["plan", "--mode=shadow", ...args];
  const bad = [
    ["plan"],
    ["plan", "--mode=live"],
    ["land", "--mode=shadow"],
    ["--mode=shadow"],
    plan("extra"),
    plan("--mode", "shadow"),
    plan("--batch-id"),
    plan("--force"),
    plan("--batch-id=../main"),
    plan("--batch-id=.."),
    plan("--batch-id=a.lock"),
    plan(`--batch-id=${"a".repeat(65)}`),
    plan("--validate=success"),
    plan(`--candidate-sha=${SHA}`),
    plan("--batch-id=a\nhas_batch=true"),
    plan("--pr-numbers=1;id"),
    plan("--pr-numbers=0"),
    plan("--bisect-depth=6"),
    plan("--lane=2"),
    plan("--lane=01"),
    plan("--bisect-depth=-1"),
    plan("--expected-base-sha=main"),
    plan("--expected-probe-tree=main^{tree}"),
    plan(`--expected-probe-tree=${SHA}\n`),
  ];
  for (const argv of bad) assert.throws(() => parseCommand(argv, 9, "1"), JSON.stringify(argv));
  assert.throws(() => parseCommand(plan(), Number.NaN, "1"), /GITHUB_RUN_ID/u);
  assert.throws(() => parseCommand(plan(), 9, "0"), /GITHUB_RUN_ATTEMPT/u);
});

void test("the shadow coordinator names no operation that lands or writes to a pull request", () => {
  const source = readFileSync(new URL("coordinator.ts", import.meta.url), "utf8");
  const forbidden =
    /pushAtomicLand|retargetBeforePush|restoreRetargets|\.retarget\(|commentFailure|removeLabel|addLabel|postStatus|setBody|retarget\.ts/u;
  assert.doesNotMatch(source, forbidden);
  assert.doesNotMatch(source, /pushCandidate|deleteRemoteBranch|deleteBranch|clearWalCas/u);
  assert.match(
    source,
    /github: Pick<\s*GitHub,\s*"openPulls" \| "findDispatchedRun" \| "rerunFailedJobs" \| "cancelRun" \| "dispatchWorkflow"\s*>/u,
  );
  const imports = [...source.matchAll(/from "([^"]+)"/gu)].map(([, name]) => name ?? "");
  assert.ok(
    imports.every((name) => /^(?:node:|\.\/[\w-]+\.ts$)/u.test(name)),
    imports.join(),
  );
});

void test("hasActiveSiblings returns false only when every sibling hook finished and no other job is active", async () => {
  const row = (id: number, name: string, conclusion: string | null) => ({
    id,
    name,
    html_url: `u${id}`,
    conclusion,
    steps: [],
  });
  const list = (jobs: unknown[], total = jobs.length) =>
    Response.json({ total_count: total, jobs });
  const finished = [
    row(1, "plan", "success"),
    row(2, "validate / validate", "success"),
    row(3, "on-fail-validate", "skipped"),
    row(4, "native-engine / Native engine (ubuntu-22.04)", "success"),
    row(5, "on-fail-native-engine", "skipped"),
    row(6, "on-fail-engine-build", "skipped"),
    row(7, "typescript-unit / ts-unit-and-gates", "success"),
    row(8, "on-fail-typescript-unit", "skipped"),
    row(9, "typescript / typescript", "failure"),
    row(10, "on-fail-typescript", null),
  ];
  const check = (reply: () => Promise<Response>) =>
    createActions("o/r", "token", reply).hasActiveSiblings?.(7, "typescript");
  assert.equal(await check(() => Promise.resolve(list(finished))), false);
  assert.equal(
    await check(() =>
      Promise.resolve(list([...finished, row(9, "native-engine / native-linux-host", null)])),
    ),
    true,
  );
  assert.equal(
    await check(() =>
      Promise.resolve(list(finished.filter((item) => item.name !== "on-fail-native-engine"))),
    ),
    true,
  );
  assert.equal(
    await check(() =>
      Promise.resolve(
        list(
          finished.map((item) =>
            item.name === "on-fail-validate" ? { ...item, conclusion: null } : item,
          ),
        ),
      ),
    ),
    true,
  );
  assert.equal(await check(() => Promise.resolve(list(finished, 101))), true);
  assert.equal(await check(() => Promise.resolve(new Response("", { status: 404 }))), true);
  assert.equal(await check(() => Promise.resolve(new Response("", { status: 500 }))), true);
  assert.equal(await check(() => Promise.reject(new Error("network down"))), true);
});
