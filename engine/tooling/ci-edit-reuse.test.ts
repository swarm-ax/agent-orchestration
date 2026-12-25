import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { decideEditReuse, hashWorkflowContent, type ReuseDeps } from "./ci-edit-reuse.ts";

const REPO = "example/repo";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const DIFF_BASE = "c".repeat(40);
const MERGE_SHA = "d".repeat(40);
const OTHER_SHA = "e".repeat(40);
const WORKFLOW_TEXT = "name: validate\n# sample workflow\n";
const WORKFLOW_HASH = createHash("sha256").update(WORKFLOW_TEXT, "utf8").digest("hex");
const STAMP_NAME = `Workflow hash ${WORKFLOW_HASH} base ${DIFF_BASE}`;

type JobFixture = {
  name: string;
  status: string;
  conclusion: string | null;
  head_sha: string;
  steps?: { name: string; status: string; conclusion: string | null }[];
};

type RunFixture = {
  id: number;
  event: string;
  path: string;
  status: string;
  conclusion: string | null;
  run_attempt: number;
  head_sha: string;
  repository: { full_name: string };
  head_repository: { id: number };
  pull_requests: {
    number: number;
    head: { sha: string; repo: { id: number } };
    base: { sha: string; ref: string; repo: { id: number } };
  }[];
};

const prMeta = () => ({
  number: 7,
  head: { sha: HEAD, repo: { id: 101 } },
  base: { sha: BASE, ref: "main", repo: { id: 101, full_name: REPO } },
});

const makePrEntry = (overrides: Partial<RunFixture["pull_requests"][number]> = {}) => ({
  number: 7,
  head: { sha: HEAD, repo: { id: 101 } },
  base: { sha: BASE, ref: "main", repo: { id: 101 } },
  ...overrides,
});

const makeRun = (overrides: Partial<RunFixture> = {}): RunFixture => ({
  id: 42,
  event: "pull_request",
  path: ".github/workflows/validate.yml",
  status: "completed",
  conclusion: "success",
  run_attempt: 1,
  head_sha: HEAD,
  repository: { full_name: REPO },
  head_repository: { id: 101 },
  pull_requests: [makePrEntry()],
  ...overrides,
});

const job = (
  name: string,
  conclusion: string | null = "success",
  extra: Partial<JobFixture> = {},
): JobFixture => ({ name, status: "completed", conclusion, head_sha: HEAD, ...extra });

const makeGreenJobs = (stampName = STAMP_NAME): JobFixture[] => [
  job("Select unit shards", "success", {
    steps: [{ name: stampName, status: "completed", conclusion: "success" }],
  }),
  job("Gate fuzz"),
  job("Repository rules check"),
  job("unit (1/2)"),
  job("unit (2/2)"),
  job("validate"),
  job("edited-metadata", "skipped"),
  job("Python 3.10 compatibility", "skipped"),
  job("Cancel runs of older heads"),
];

const withRulesFailed = (jobs: JobFixture[]) =>
  jobs.map((j) =>
    j.name === "Repository rules check" || j.name === "validate"
      ? { ...j, conclusion: "failure" }
      : j,
  );

function makeHarness(options?: {
  event?: Record<string, unknown>;
  env?: Record<string, string | undefined>;
  runs?: RunFixture[] | ((callIndex: number) => RunFixture[]);
  jobsByRun?: Record<number, JobFixture[] | { total_count: number; jobs: JobFixture[] }>;
  livePr?: { head: { sha: string }; base: { sha: string; ref: string } };
  workflowText?: string;
  parents?: string[];
  maxWaitMs?: number;
  pollIntervalMs?: number;
  ghApi?: (endpoint: string) => unknown;
}) {
  const eventPayload = options?.event ?? {
    action: "edited",
    changes: { body: { from: "before" } },
    pull_request: prMeta(),
  };
  const env: Record<string, string | undefined> = {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: REPO,
    GITHUB_RUN_ID: "99",
    GITHUB_SHA: MERGE_SHA,
    GITHUB_EVENT_PATH: "/fake/event.json",
    ...options?.env,
  };
  let clock = 1000;
  let listCalls = 0;
  const jobsByRun = options?.jobsByRun ?? { 42: makeGreenJobs() };
  const deps: ReuseDeps = {
    readFile(filePath: string): string {
      if (filePath === "/fake/event.json") return JSON.stringify(eventPayload);
      if (filePath === ".github/workflows/validate.yml")
        return options?.workflowText ?? WORKFLOW_TEXT;
      throw new Error(`unexpected file read: ${filePath}`);
    },
    gitParents: () => options?.parents ?? [MERGE_SHA, DIFF_BASE, HEAD],
    ghApi(endpoint: string): unknown {
      if (options?.ghApi !== undefined) return options.ghApi(endpoint);
      if (endpoint.startsWith(`repos/${REPO}/actions/workflows/validate.yml/runs?`)) {
        const list =
          typeof options?.runs === "function"
            ? options.runs(listCalls++)
            : (options?.runs ?? [makeRun()]);
        return { total_count: list.length, workflow_runs: list };
      }
      const m = /^repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/attempts\/1\/jobs/u.exec(endpoint);
      if (m !== null) {
        const entry = jobsByRun[Number(m[1])];
        if (entry === undefined) throw new Error(`missing jobs for run ${m[1]}`);
        return Array.isArray(entry) ? { total_count: entry.length, jobs: entry } : entry;
      }
      if (endpoint === `repos/${REPO}/pulls/7`) {
        return options?.livePr ?? { head: { sha: HEAD }, base: { sha: BASE, ref: "main" } };
      }
      throw new Error(`unexpected endpoint: ${endpoint}`);
    },
    now: () => clock,
    sleep: (ms: number) => {
      clock += ms;
      return Promise.resolve();
    },
    ...(options?.maxWaitMs !== undefined ? { maxWaitMs: options.maxWaitMs } : {}),
    ...(options?.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
  };
  return { env, deps };
}

await test("hashWorkflowContent matches sha256 hex digest", () => {
  assert.equal(hashWorkflowContent(WORKFLOW_TEXT), WORKFLOW_HASH);
  assert.notEqual(hashWorkflowContent(WORKFLOW_TEXT + " "), WORKFLOW_HASH);
});

await test("reuses green full run on body/title edit and ready_for_review", async () => {
  for (const event of [
    { action: "edited", changes: { body: { from: "a" } }, pull_request: prMeta() },
    {
      action: "edited",
      changes: { title: { from: "a" }, body: { from: "b" } },
      pull_request: prMeta(),
    },
    { action: "ready_for_review", pull_request: prMeta() },
  ]) {
    const { env, deps } = makeHarness({ event });
    const res = await decideEditReuse(env, deps);
    assert.deepEqual(
      { v: res.verified, r: res.rulesVerified, w: res.waitedMs, id: res.matchedRunId },
      { v: true, r: true, w: 0, id: 42 },
    );
  }
});

await test("reuses empty-matrix docs PR only when validate succeeded", async () => {
  const emptyJobs = [
    ...makeGreenJobs().filter((j) => !j.name.startsWith("unit (")),
    job("unit (${{ matrix.shard }})", "skipped"),
  ];
  const ok = makeHarness({ jobsByRun: { 42: emptyJobs } });
  assert.equal((await decideEditReuse(ok.env, ok.deps)).verified, true);
  const bad = makeHarness({
    runs: [makeRun({ conclusion: "failure" })],
    jobsByRun: { 42: withRulesFailed(emptyJobs) },
  });
  assert.equal((await decideEditReuse(bad.env, bad.deps)).verified, false);
});

await test("reuses green shards after Repository rules check failure and forces full rules", async () => {
  const { env, deps } = makeHarness({
    runs: [makeRun({ conclusion: "failure" })],
    jobsByRun: { 42: withRulesFailed(makeGreenJobs()) },
  });
  const res = await decideEditReuse(env, deps);
  assert.equal(res.verified, true);
  assert.equal(res.rulesVerified, false);
  assert.equal(res.matchedRunId, 42);
});

await test("rejects reuse on failed/malformed shards, Gate fuzz, selection, or disagreeing runs", async () => {
  const cases: JobFixture[][] = [
    makeGreenJobs().map((j) => (j.name === "unit (2/2)" ? { ...j, conclusion: "failure" } : j)),
    makeGreenJobs().map((j) => (j.name === "unit (2/2)" ? { ...j, conclusion: "cancelled" } : j)),
    makeGreenJobs().map((j) => (j.name === "unit (2/2)" ? { ...j, conclusion: "skipped" } : j)),
    makeGreenJobs().map((j) => (j.name === "Gate fuzz" ? { ...j, conclusion: "failure" } : j)),
    makeGreenJobs().map((j) =>
      j.name === "Select unit shards" ? { ...j, conclusion: "failure" } : j,
    ),
    makeGreenJobs().filter((j) => j.name !== "Gate fuzz"),
    [...makeGreenJobs(), job("unit (1/2)")],
    makeGreenJobs().map((j) => (j.name === "unit (2/2)" ? { ...j, name: "unit (2/3)" } : j)),
    makeGreenJobs().map((j) => (j.name === "unit (2/2)" ? { ...j, name: "unit (3/2)" } : j)),
    [...makeGreenJobs(), job("unit", "skipped")],
    [...withRulesFailed(makeGreenJobs()), job("extra-check", "failure")],
  ];
  for (const broken of cases) {
    const { env, deps } = makeHarness({
      runs: [makeRun({ conclusion: "failure" })],
      jobsByRun: { 42: broken },
    });
    assert.equal((await decideEditReuse(env, deps)).verified, false);
  }
  const failedShard = makeGreenJobs().map((j) =>
    j.name === "unit (1/2)" || j.name === "validate" ? { ...j, conclusion: "failure" } : j,
  );
  const disagree = makeHarness({
    runs: [makeRun({ id: 43 }), makeRun({ id: 42, conclusion: "failure" })],
    jobsByRun: { 43: makeGreenJobs(), 42: failedShard },
  });
  assert.equal((await decideEditReuse(disagree.env, disagree.deps)).verified, false);
});

await test("rejects workflow hash mismatch, missing/failed stamp, and base-moved drift", async () => {
  const unstamped = makeGreenJobs().map((j) =>
    j.name === "Select unit shards" ? { ...j, steps: [] } : j,
  );
  const failedStamp = makeGreenJobs().map((j) =>
    j.name === "Select unit shards"
      ? { ...j, steps: [{ name: STAMP_NAME, status: "completed", conclusion: "failure" }] }
      : j,
  );
  const baseMovedRun = makeRun({
    pull_requests: [makePrEntry({ base: { sha: OTHER_SHA, ref: "main", repo: { id: 101 } } })],
  });
  const baseRetarget = {
    action: "edited",
    changes: { base: { ref: { from: "old" } } },
    pull_request: prMeta(),
  };
  for (const h of [
    makeHarness({ workflowText: WORKFLOW_TEXT + "\n# changed\n" }),
    makeHarness({ jobsByRun: { 42: unstamped } }),
    makeHarness({ jobsByRun: { 42: failedStamp } }),
    makeHarness({ parents: [MERGE_SHA, OTHER_SHA, HEAD] }),
    makeHarness({ runs: [baseMovedRun] }),
    makeHarness({ event: baseRetarget }),
  ]) {
    assert.equal((await decideEditReuse(h.env, h.deps)).verified, false);
  }
  const stale = makeHarness({
    runs: [makeRun({ id: 50 }), makeRun({ id: 41 })],
    jobsByRun: {
      50: makeGreenJobs(STAMP_NAME),
      41: makeGreenJobs(`Workflow hash ${WORKFLOW_HASH} base ${OTHER_SHA}`),
    },
  });
  const res = await decideEditReuse(stale.env, stale.deps);
  assert.equal(res.verified, true);
  assert.equal(res.matchedRunId, 50);
});

await test("rejects merge_group, non-metadata actions, foreign runs, and invalid checkout", async () => {
  for (const eventName of ["merge_group", "push", "workflow_dispatch"]) {
    const h = makeHarness({ env: { GITHUB_EVENT_NAME: eventName } });
    assert.equal((await decideEditReuse(h.env, h.deps)).verified, false);
  }
  for (const action of ["opened", "synchronize", "reopened", "labeled"]) {
    const h = makeHarness({ event: { action, pull_request: prMeta() } });
    assert.equal((await decideEditReuse(h.env, h.deps)).verified, false);
  }
  for (const badRun of [
    makeRun({ id: 99 }),
    makeRun({ event: "push" }),
    makeRun({ path: ".github/workflows/other.yml" }),
    makeRun({ repository: { full_name: "fork/repo" } }),
    makeRun({ head_sha: OTHER_SHA }),
    makeRun({ head_repository: { id: 202 } }),
    makeRun({ run_attempt: 2 }),
    makeRun({ pull_requests: [] }),
    makeRun({ pull_requests: [makePrEntry({ number: 8 })] }),
    makeRun({
      pull_requests: [makePrEntry({ base: { sha: BASE, ref: "release", repo: { id: 101 } } })],
    }),
    makeRun({
      pull_requests: [makePrEntry({ base: { sha: BASE, ref: "main", repo: { id: 999 } } })],
    }),
  ]) {
    const h = makeHarness({ runs: [badRun] });
    assert.equal((await decideEditReuse(h.env, h.deps)).verified, false);
  }
  for (const parents of [
    [MERGE_SHA],
    [MERGE_SHA, DIFF_BASE],
    [OTHER_SHA, DIFF_BASE, HEAD],
    [MERGE_SHA, DIFF_BASE, OTHER_SHA],
  ]) {
    const h = makeHarness({ parents });
    assert.equal((await decideEditReuse(h.env, h.deps)).verified, false);
  }
  const truncated = makeHarness({ jobsByRun: { 42: { total_count: 50, jobs: makeGreenJobs() } } });
  assert.equal((await decideEditReuse(truncated.env, truncated.deps)).verified, false);
  const wrongHead = makeGreenJobs().map((j) =>
    j.name === "unit (1/2)" ? { ...j, head_sha: OTHER_SHA } : j,
  );
  const h = makeHarness({ jobsByRun: { 42: wrongHead } });
  assert.equal((await decideEditReuse(h.env, h.deps)).verified, false);
});

await test("bounded wait during in-progress code run handles green, body-fail, shard-fail, force-push, timeout", async () => {
  const green = makeHarness({
    runs: (i) => [
      makeRun({
        status: i < 2 ? "in_progress" : "completed",
        conclusion: i < 2 ? null : "success",
      }),
    ],
    maxWaitMs: 60_000,
    pollIntervalMs: 15_000,
  });
  const greenRes = await decideEditReuse(green.env, green.deps);
  assert.deepEqual(
    { v: greenRes.verified, r: greenRes.rulesVerified, w: greenRes.waitedMs },
    { v: true, r: true, w: 30_000 },
  );

  const bodyFail = makeHarness({
    runs: (i) => [
      makeRun({ status: i < 1 ? "queued" : "completed", conclusion: i < 1 ? null : "failure" }),
    ],
    jobsByRun: { 42: withRulesFailed(makeGreenJobs()) },
    maxWaitMs: 60_000,
    pollIntervalMs: 10_000,
  });
  const bodyRes = await decideEditReuse(bodyFail.env, bodyFail.deps);
  assert.deepEqual(
    { v: bodyRes.verified, r: bodyRes.rulesVerified, w: bodyRes.waitedMs },
    { v: true, r: false, w: 10_000 },
  );

  const timedOut = makeHarness({
    runs: () => [makeRun({ status: "in_progress", conclusion: null })],
    maxWaitMs: 25_000,
    pollIntervalMs: 10_000,
  });
  const timeoutRes = await decideEditReuse(timedOut.env, timedOut.deps);
  assert.equal(timeoutRes.verified, false);
  assert.equal(timeoutRes.waitedMs, 25_000);

  const forcePush = makeHarness({
    runs: () => [makeRun({ status: "in_progress", conclusion: null })],
    livePr: { head: { sha: OTHER_SHA }, base: { sha: BASE, ref: "main" } },
    maxWaitMs: 120_000,
    pollIntervalMs: 10_000,
  });
  const fpRes = await decideEditReuse(forcePush.env, forcePush.deps);
  assert.equal(fpRes.verified, false);
  assert.equal(fpRes.waitedMs, 0);

  const badShard = makeGreenJobs().map((j) =>
    j.name === "unit (1/2)" || j.name === "validate" ? { ...j, conclusion: "failure" } : j,
  );
  const failWait = makeHarness({
    runs: (i) => [
      makeRun({
        status: i < 1 ? "in_progress" : "completed",
        conclusion: i < 1 ? null : "failure",
      }),
    ],
    jobsByRun: { 42: badShard },
    maxWaitMs: 60_000,
    pollIntervalMs: 10_000,
  });
  assert.equal((await decideEditReuse(failWait.env, failWait.deps)).verified, false);
});

await test("handles cancelled-run false alarms, prior metadata-only runs, pagination, and API errors", async () => {
  const withCancelled = makeHarness({
    runs: [makeRun({ id: 44, conclusion: "cancelled" }), makeRun({ id: 42 })],
    jobsByRun: { 42: makeGreenJobs() },
  });
  assert.equal((await decideEditReuse(withCancelled.env, withCancelled.deps)).verified, true);

  const onlyCancelled = makeHarness({
    runs: [makeRun({ id: 44, conclusion: "cancelled" })],
    jobsByRun: {},
  });
  assert.equal((await decideEditReuse(onlyCancelled.env, onlyCancelled.deps)).verified, false);

  const metaJobs = [
    job("edited-metadata"),
    job("Select unit shards", "skipped"),
    job("Gate fuzz", "skipped"),
    job("Repository rules check"),
    job("validate"),
  ];
  const onlyMeta = makeHarness({ runs: [makeRun({ id: 45 })], jobsByRun: { 45: metaJobs } });
  assert.equal((await decideEditReuse(onlyMeta.env, onlyMeta.deps)).verified, false);

  const failedMeta = makeHarness({
    runs: [makeRun({ id: 45, conclusion: "failure" }), makeRun({ id: 42 })],
    jobsByRun: { 45: withRulesFailed(metaJobs), 42: makeGreenJobs() },
  });
  const fmRes = await decideEditReuse(failedMeta.env, failedMeta.deps);
  assert.equal(fmRes.verified, true);
  assert.equal(fmRes.rulesVerified, false);

  const paged = makeHarness({
    ghApi(endpoint: string) {
      if (endpoint.includes("/runs?")) return { total_count: 1, workflow_runs: [makeRun()] };
      const all = makeGreenJobs();
      return endpoint.includes("page=2")
        ? { total_count: all.length, jobs: all.slice(5) }
        : { total_count: all.length, jobs: all.slice(0, 5) };
    },
  });
  assert.equal((await decideEditReuse(paged.env, paged.deps)).verified, true);

  const apiErr = makeHarness({
    ghApi() {
      throw new Error("API 500");
    },
  });
  assert.equal((await decideEditReuse(apiErr.env, apiErr.deps)).verified, false);
});
