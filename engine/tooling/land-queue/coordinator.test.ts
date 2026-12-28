import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { classifyFailure } from "./classify.ts";
import { createActions, observeJobs, parseCommand, type Job } from "./coordinator.ts";

const SHA = "c".repeat(40);
const GREEN = { validate: "success", typescript: "success", "native-engine": "success" } as const;
const job = (name: string, over: Partial<Job> = {}): Job => ({
  name,
  html_url: `https://github.test/${name.length}`,
  conclusion: "failure",
  steps: [{ name: "Run unit tests", conclusion: "failure" }],
  notes: ["Process completed with exit code 1."],
  ...over,
});
const decide = (results: Parameters<typeof observeJobs>[0], jobs: Job[], infraRetries = 0) => {
  const steps = observeJobs(results, jobs);
  const decision = classifyFailure({ steps, batchSize: 2, infraRetries, nowMs: 0 });
  return "failureClass" in decision
    ? `${decision.action}:${decision.failureClass}`
    : decision.action;
};
const typescript = { ...GREEN, typescript: "failure" } as const;

void test("passes only when every required suite succeeded", () => {
  assert.equal(decide(GREEN, []), "pass");
  for (const result of ["skipped", "cancelled", "failure"] as const)
    assert.equal(decide({ ...GREEN, validate: result }, []), "retry-failed-jobs:infrastructure");
});

void test("bisects a real defect although fail-fast cancelled its sibling shards", () => {
  const jobs = [
    job("typescript / ts-process-queue (1/4)"),
    job("typescript / ts-process-queue (2/4)", { conclusion: "cancelled", steps: [] }),
    job("typescript / typescript"),
  ];
  assert.equal(decide(typescript, jobs), "bisect:functional-defect");
});

void test("treats exit 137, lost runners and evidence uploads as retryable", () => {
  const aggregate = job("typescript / typescript");
  const cases: [Partial<Job>, string][] = [
    [{ notes: ["Process completed with exit code 137."] }, "environment"],
    [{ notes: ["The hosted runner lost communication with the server."] }, "infrastructure"],
    [{ steps: [] }, "infrastructure"],
    [{ conclusion: "cancelled" }, "infrastructure"],
    [{ steps: [{ name: "Upload validation marker", conclusion: "failure" }] }, "infrastructure"],
  ];
  for (const [over, failureClass] of cases) {
    const jobs = [job("typescript / ts-bridge", over), aggregate];
    assert.equal(decide(typescript, jobs), `retry-failed-jobs:${failureClass}`);
    assert.equal(decide(typescript, jobs, 1), `backoff:${failureClass}`);
  }
});

void test("blames a job that exceeded its time limit", () => {
  const notes = ["The job has exceeded the maximum execution time of 25m0s"];
  const hung = job("validate / validate", { conclusion: "cancelled", steps: [], notes });
  assert.equal(decide({ ...GREEN, validate: "cancelled" }, [hung]), "bisect:functional-defect");
});

void test("reads runs, failed jobs and annotations with bounded retries", async () => {
  const urls: string[] = [];
  let failures = 1;
  const raw = [
    { id: 1, name: "validate / validate", html_url: "u1", conclusion: "success", steps: [] },
    {
      id: 2,
      name: "typescript / ts-bridge",
      html_url: "u2",
      conclusion: "failure",
      steps: [
        { name: "Set up job", conclusion: "success" },
        { name: "Tests", conclusion: "failure" },
      ],
    },
  ];
  const actions = createActions("o/r", "secret-token", (url) => {
    urls.push(url.replace("https://api.github.com/repos/o/r/", ""));
    if (failures-- > 0) return Promise.resolve(new Response("", { status: 502 }));
    if (url.endsWith("/annotations")) return Promise.resolve(Response.json([{ message: "note" }]));
    if (url.includes("/jobs?"))
      return Promise.resolve(Response.json({ total_count: 2, jobs: raw }));
    if (url.endsWith("/404")) return Promise.resolve(new Response("", { status: 404 }));
    return Promise.resolve(Response.json({ status: "completed", run_attempt: 2 }));
  });
  const [failed, ...rest] = await actions.badJobs(7);
  assert.deepEqual(rest, []);
  assert.deepEqual([failed?.html_url, failed?.notes], ["u2", ["note"]]);
  assert.deepEqual(failed?.steps, [{ name: "Tests", conclusion: "failure" }]);
  const path = "actions/runs/7/jobs?filter=latest&per_page=100";
  assert.deepEqual(urls, [path, path, "check-runs/2/annotations"]);
  assert.equal((await actions.run(7))?.run_attempt, 2);
  assert.equal(await actions.run(404), undefined);
});

void test("refuses an incomplete job list, a denied read and a dead network", async () => {
  const partial = createActions("o/r", "secret-token", () =>
    Promise.resolve(Response.json({ total_count: 101, jobs: [] })),
  );
  await assert.rejects(partial.badJobs(7), /incomplete job list/u);
  let calls = 0;
  const denied = createActions("o/r", "secret-token", () => {
    calls += 1;
    return Promise.resolve(new Response("secret-token", { status: 403 }));
  });
  await assert.rejects(denied.run(7), (error: Error) => {
    assert.match(error.message, /failed \(403\)/u);
    return !error.message.includes("secret-token");
  });
  assert.equal(calls, 1);
  const dead = createActions("o/r", "secret-token", () => {
    calls += 1;
    return Promise.reject(new Error("socket hang up"));
  });
  await assert.rejects(dead.run(7), /failed \(network\)/u);
  assert.equal(calls, 4);
});

void test("parses the workflow command lines", () => {
  const empty = ["plan", "--mode", "shadow", "--batch-id=", "--pr-numbers=", "--bisect-depth=0"];
  assert.deepEqual(parseCommand(empty, 9, "2"), {
    command: "plan",
    input: { runId: 9, batchId: "9-2", prNumbers: [], bisectDepth: 0 },
  });
  const results = ["--validate=success", "--typescript=failure", "--native-engine=cancelled"];
  const args = ["--mode=shadow", "--batch-id=s1", "--pr-numbers=101, 102", "--bisect-depth=1"];
  const finalize = ["finalize", ...args, `--candidate-sha=${SHA}`];
  assert.deepEqual(parseCommand([...finalize, ...results], 9, "1"), {
    command: "finalize",
    input: {
      runId: 9,
      batchId: "s1",
      prNumbers: [101, 102],
      bisectDepth: 1,
      candidateSha: SHA,
      results: { validate: "success", typescript: "failure", "native-engine": "cancelled" },
    },
  });
  assert.throws(() => parseCommand([...finalize, ...results.slice(1)], 9, "1"), /validate/u);
  assert.throws(() => parseCommand(["finalize", ...args, ...results], 9, "1"), /candidate-sha/u);
});

void test("rejects every mode but shadow and every unsafe input", () => {
  const plan = (...args: string[]) => ["plan", "--mode=shadow", ...args];
  const bad = [
    ["plan"],
    ["plan", "--mode=live"],
    ["land", "--mode=shadow"],
    ["--mode=shadow"],
    plan("extra"),
    plan("--force"),
    plan("--batch-id=../main"),
    plan("--batch-id=a\nhas_batch=true"),
    plan("--pr-numbers=1;id"),
    plan("--pr-numbers=0"),
    plan("--bisect-depth=5"),
    plan("--bisect-depth=-1"),
  ];
  for (const argv of bad) assert.throws(() => parseCommand(argv, 9, "1"), JSON.stringify(argv));
  assert.throws(() => parseCommand(plan(), Number.NaN, "1"), /GITHUB_RUN_ID/u);
});

void test("the shadow coordinator names no operation that lands or writes to a pull request", () => {
  const source = readFileSync(new URL("coordinator.ts", import.meta.url), "utf8");
  const forbidden =
    /pushAtomicLand|retargetBeforePush|restoreRetargets|\.retarget\(|commentFailure|removeLabel|addLabel|postStatus|setBody|dispatchWorkflow|retarget\.ts/u;
  assert.doesNotMatch(source, forbidden);
  assert.match(
    source,
    /github: Pick<GitHub, "openPulls" \| "findDispatchedRun" \| "rerunFailedJobs">/u,
  );
  const imports = [...source.matchAll(/from "([^"]+)"/gu)].map(([, name]) => name ?? "");
  assert.ok(
    imports.every((name) => /^(?:node:|\.\/[\w-]+\.ts$)/u.test(name)),
    imports.join(),
  );
});
