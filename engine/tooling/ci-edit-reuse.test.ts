import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { decideEditReuse, hashWorkflowContent, type ReuseDeps } from "./ci-edit-reuse.ts";

const REPO = "example/repo";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const DIFF_BASE = "c".repeat(40);
const MERGE_SHA = "d".repeat(40);
const TREE_SHA = "1".repeat(40);
const OTHER_SHA = "e".repeat(40);
const WORKFLOW_TEXT = "name: validate\n# sample workflow\n";
const WORKFLOW_HASH = createHash("sha256").update(WORKFLOW_TEXT, "utf8").digest("hex");
const STAMP_NAME = `Workflow hash ${WORKFLOW_HASH} base ${DIFF_BASE} tree ${TREE_SHA}`;
const STEP_RULES = "Check repo rules (PRs also require a fragment for guarded changes)";
const STEP_PR_BODY = "Check required sections in skill PR bodies";
const STEP_SELECT = "Select unit tests";
const STEP_UNIT = "Run unit tests";
const STEP_FUZZ = "Fuzz changed gate rules";

type StepFixture = { name: string; status: string; conclusion: string | null };
type JobFixture = {
  name: string;
  status: string;
  conclusion: string | null;
  head_sha: string;
  steps?: StepFixture[];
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

const step = (
  name: string,
  conclusion: string | null = "success",
  status = "completed",
): StepFixture => ({ name, status, conclusion });

const job = (
  name: string,
  conclusion: string | null = "success",
  extra: Partial<JobFixture> = {},
): JobFixture => ({ name, status: "completed", conclusion, head_sha: HEAD, ...extra });

const makeGreenSteps = (stampName = STAMP_NAME): StepFixture[] => [
  step("Check prior edit reuse", "skipped"),
  step(stampName),
  step(STEP_PR_BODY),
  step(STEP_RULES),
  step(STEP_FUZZ),
  step(STEP_SELECT),
  step(STEP_UNIT),
];

const makeGreenJobs = (stampName = STAMP_NAME): JobFixture[] => [
  job("validate", "success", { steps: makeGreenSteps(stampName) }),
  job("Cancel runs of older heads"),
];

const patchValidateSteps = (
  jobs: JobFixture[],
  fn: (steps: StepFixture[]) => StepFixture[],
  jobPatch: Partial<JobFixture> = {},
): JobFixture[] =>
  jobs.map((j) => (j.name === "validate" ? { ...j, ...jobPatch, steps: fn(j.steps ?? []) } : j));

const withRulesFailed = (jobs: JobFixture[]) =>
  patchValidateSteps(
    jobs,
    (steps) => steps.map((s) => (s.name === STEP_RULES ? { ...s, conclusion: "failure" } : s)),
    { conclusion: "failure" },
  );

type JobsPageSpec =
  | JobFixture[]
  | { total_count: number; pages: JobFixture[][] }
  | { total_count: number; jobs: JobFixture[] };

function makeHarness(options?: {
  event?: Record<string, unknown>;
  env?: Record<string, string | undefined>;
  runs?: RunFixture[];
  runsResponse?: unknown;
  jobsByRun?: Record<number, JobsPageSpec>;
  workflowText?: string;
  parents?: string[];
  tree?: string;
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
  const jobsByRun = options?.jobsByRun ?? { 42: makeGreenJobs() };
  const deps: ReuseDeps = {
    readFile(filePath: string): string {
      if (filePath === "/fake/event.json") return JSON.stringify(eventPayload);
      if (filePath === ".github/workflows/validate.yml")
        return options?.workflowText ?? WORKFLOW_TEXT;
      throw new Error(`unexpected file read: ${filePath}`);
    },
    gitParents: () => options?.parents ?? [MERGE_SHA, DIFF_BASE, HEAD],
    gitTree: () => options?.tree ?? TREE_SHA,
    ghApi(endpoint: string): unknown {
      if (options?.ghApi !== undefined) return options.ghApi(endpoint);
      if (endpoint.startsWith(`repos/${REPO}/actions/workflows/validate.yml/runs?`)) {
        if (options?.runsResponse !== undefined) return options.runsResponse;
        const list = options?.runs ?? [makeRun()];
        return { total_count: list.length, workflow_runs: list };
      }
      const m =
        /^repos\/[^/]+\/[^/]+\/actions\/runs\/(\d+)\/attempts\/1\/jobs\?per_page=100(?:&page=(\d+))?$/u.exec(
          endpoint,
        );
      if (m !== null) {
        const entry = jobsByRun[Number(m[1])];
        if (entry === undefined) throw new Error(`missing jobs for run ${m[1]}`);
        const page = m[2] !== undefined ? Number(m[2]) : 1;
        if (Array.isArray(entry)) {
          return { total_count: entry.length, jobs: page === 1 ? entry : [] };
        }
        if ("pages" in entry) {
          return { total_count: entry.total_count, jobs: entry.pages[page - 1] ?? [] };
        }
        return { total_count: entry.total_count, jobs: page === 1 ? entry.jobs : [] };
      }
      throw new Error(`unexpected endpoint: ${endpoint}`);
    },
  };
  return { env, deps };
}

await test("hashWorkflowContent matches sha256 hex digest", () => {
  assert.equal(hashWorkflowContent(WORKFLOW_TEXT), WORKFLOW_HASH);
  assert.notEqual(hashWorkflowContent(WORKFLOW_TEXT + " "), WORKFLOW_HASH);
});

await test("reuses green full run on body/title edit, ready_for_review, and when own run is in_progress", () => {
  for (const event of [
    { action: "edited", changes: { body: { from: "a" } }, pull_request: prMeta() },
    { action: "edited", changes: { title: { from: "a" } }, pull_request: prMeta() },
    {
      action: "edited",
      changes: { title: { from: "a" }, body: { from: "b" } },
      pull_request: prMeta(),
    },
    { action: "ready_for_review", pull_request: prMeta() },
  ]) {
    const h = makeHarness({
      event,
      runs: [makeRun({ id: 99, status: "in_progress", conclusion: null }), makeRun({ id: 42 })],
    });
    const res = decideEditReuse(h.env, h.deps);
    assert.deepEqual(
      { v: res.verified, r: res.rulesVerified, id: res.matchedRunId },
      { v: true, r: true, id: 42 },
    );
  }
  const advisoryFail = makeGreenJobs().map((j) =>
    j.name === "Cancel runs of older heads" ? { ...j, conclusion: "failure" } : j,
  );
  const h = makeHarness({ jobsByRun: { 42: advisoryFail } });
  assert.equal(decideEditReuse(h.env, h.deps).verified, true);
});

const skippedDraftJobs = () => makeGreenJobs().map((j) => job(j.name, "skipped"));

await test("ready_for_review cannot reuse an all-skipped draft run on the same head", () => {
  for (const conclusion of ["skipped", "success"]) {
    const h = makeHarness({
      event: { action: "ready_for_review", pull_request: prMeta() },
      runs: [makeRun({ conclusion })],
      jobsByRun: { 42: skippedDraftJobs() },
    });
    assert.equal(decideEditReuse(h.env, h.deps).verified, false);
  }
});

await test("body and title edits reuse green validation despite an older all-skipped draft run", () => {
  for (const field of ["body", "title"]) {
    for (const conclusion of ["skipped", "success"]) {
      const h = makeHarness({
        event: { action: "edited", changes: { [field]: { from: "old" } }, pull_request: prMeta() },
        runs: [makeRun(), makeRun({ id: 41, conclusion })],
        jobsByRun: { 42: makeGreenJobs(), 41: skippedDraftJobs() },
      });
      assert.deepEqual(decideEditReuse(h.env, h.deps), {
        verified: true,
        rulesVerified: true,
        matchedRunId: 42,
        reason: "reused completed green run",
      });
    }
  }
});

await test("a skipped run with executed, unfinished, or missing jobs blocks reuse", () => {
  for (const jobs of [[], [job("validate")], [job("validate", "skipped", { status: "queued" })]]) {
    const h = makeHarness({
      runs: [makeRun(), makeRun({ id: 41, conclusion: "skipped" })],
      jobsByRun: { 42: makeGreenJobs(), 41: jobs },
    });
    assert.equal(decideEditReuse(h.env, h.deps).verified, false);
  }
});

await test("reuses empty-unit docs PR only when validate succeeded and Run unit tests was skipped", () => {
  const emptyJobs = patchValidateSteps(makeGreenJobs(), (steps) =>
    steps.map((s) => (s.name === STEP_UNIT ? { ...s, conclusion: "skipped" } : s)),
  );
  const ok = makeHarness({ jobsByRun: { 42: emptyJobs } });
  assert.equal(decideEditReuse(ok.env, ok.deps).verified, true);

  for (const [conclusion, jobs] of [
    ["failure", withRulesFailed(emptyJobs)],
    [
      "success",
      patchValidateSteps(emptyJobs, (steps) =>
        steps.map((s) => (s.name === STEP_UNIT ? { ...s, conclusion: "failure" } : s)),
      ),
    ],
    ["success", patchValidateSteps(emptyJobs, (steps) => steps, { conclusion: "failure" })],
  ] as [string, JobFixture[]][]) {
    const h = makeHarness({ runs: [makeRun({ conclusion })], jobsByRun: { 42: jobs } });
    assert.equal(decideEditReuse(h.env, h.deps).verified, false);
  }
});

await test("reuses green unit tests after rules failure and rejects inconsistent failure runs", () => {
  const h = makeHarness({
    runs: [makeRun({ conclusion: "failure" })],
    jobsByRun: { 42: withRulesFailed(makeGreenJobs()) },
  });
  const res = decideEditReuse(h.env, h.deps);
  assert.equal(res.verified, true);
  assert.equal(res.rulesVerified, false);
  assert.equal(res.matchedRunId, 42);

  const inconsistent = makeHarness({
    runs: [makeRun({ conclusion: "failure" })],
    jobsByRun: { 42: makeGreenJobs() },
  });
  const incRes = decideEditReuse(inconsistent.env, inconsistent.deps);
  assert.equal(incRes.verified, false);
  assert.equal(incRes.reason, "run conclusion inconsistent with jobs");

  const badVal = makeHarness({
    runs: [makeRun({ conclusion: "success" })],
    jobsByRun: {
      42: patchValidateSteps(makeGreenJobs(), (steps) => steps, { conclusion: "failure" }),
    },
  });
  assert.equal(decideEditReuse(badVal.env, badVal.deps).verified, false);
});

await test("rejects failed/missing unit, fuzz, selection, or extra steps/jobs even when rules failed", () => {
  const mapStep = (name: string, patch: Partial<StepFixture>) =>
    patchValidateSteps(withRulesFailed(makeGreenJobs()), (steps) =>
      steps.map((s) => (s.name === name ? { ...s, ...patch } : s)),
    );
  const dropStep = (name: string) =>
    patchValidateSteps(withRulesFailed(makeGreenJobs()), (steps) =>
      steps.filter((s) => s.name !== name),
    );
  const cases: [JobFixture[], string][] = [
    [mapStep(STEP_UNIT, { conclusion: "failure" }), "unit tests did not succeed"],
    [mapStep(STEP_UNIT, { conclusion: "cancelled" }), "unit tests did not succeed"],
    [mapStep(STEP_UNIT, { conclusion: "skipped" }), "unit tests did not succeed"],
    [mapStep(STEP_UNIT, { status: "in_progress", conclusion: null }), "unit tests did not succeed"],
    [dropStep(STEP_UNIT), "unit tests did not succeed"],
    [mapStep(STEP_FUZZ, { conclusion: "failure" }), "Gate fuzz did not succeed"],
    [dropStep(STEP_FUZZ), "Gate fuzz did not succeed"],
    [mapStep(STEP_SELECT, { conclusion: "failure" }), "selection did not succeed"],
    [dropStep(STEP_SELECT), "selection did not succeed"],
    [
      patchValidateSteps(withRulesFailed(makeGreenJobs()), (steps) => [
        ...steps,
        step("extra-step", "failure"),
      ]),
      "unexpected step failure",
    ],
    [
      [...withRulesFailed(makeGreenJobs()), job("extra-check", "failure")],
      "unexpected job failure",
    ],
    [[job("Cancel runs of older heads")], "missing validate"],
  ];
  for (const [broken, expectedReason] of cases) {
    const h = makeHarness({
      runs: [makeRun({ conclusion: "failure" })],
      jobsByRun: { 42: broken },
    });
    const res = decideEditReuse(h.env, h.deps);
    assert.equal(res.verified, false);
    assert.equal(res.rulesVerified, false);
    assert.equal(res.reason, expectedReason);
  }

  const failedUnitWithRules = mapStep(STEP_UNIT, { conclusion: "failure" });
  const disagree = makeHarness({
    runs: [makeRun({ id: 43 }), makeRun({ id: 42, conclusion: "failure" })],
    jobsByRun: { 43: makeGreenJobs(), 42: failedUnitWithRules },
  });
  const dRes = decideEditReuse(disagree.env, disagree.deps);
  assert.equal(dRes.verified, false);
  assert.equal(dRes.reason, "unit tests did not succeed");
});

await test("rejects workflow hash, diff-base, tree drift, and bad stamps; stale prior run does not poison newer match", () => {
  const unstamped = patchValidateSteps(makeGreenJobs(), (steps) =>
    steps.filter((s) => s.name !== STAMP_NAME),
  );
  const failedStamp = patchValidateSteps(makeGreenJobs(), (steps) =>
    steps.map((s) => (s.name === STAMP_NAME ? { ...s, conclusion: "failure" } : s)),
  );
  const dupStamp = patchValidateSteps(makeGreenJobs(), (steps) => [...steps, step(STAMP_NAME)]);
  for (const h of [
    makeHarness({ workflowText: WORKFLOW_TEXT + "\n# changed\n" }),
    makeHarness({ parents: [MERGE_SHA, OTHER_SHA, HEAD] }),
    makeHarness({ tree: OTHER_SHA }),
    makeHarness({ jobsByRun: { 42: unstamped } }),
    makeHarness({ jobsByRun: { 42: failedStamp } }),
    makeHarness({ jobsByRun: { 42: dupStamp } }),
    makeHarness({
      event: {
        action: "edited",
        changes: { base: { ref: { from: "old" } } },
        pull_request: prMeta(),
      },
    }),
    makeHarness({ event: { action: "edited", changes: {}, pull_request: prMeta() } }),
    makeHarness({
      event: { action: "edited", changes: { body: {}, extra: {} }, pull_request: prMeta() },
    }),
  ]) {
    assert.equal(decideEditReuse(h.env, h.deps).verified, false);
  }
  const stale = makeHarness({
    runs: [makeRun({ id: 50 }), makeRun({ id: 41 })],
    jobsByRun: {
      50: makeGreenJobs(STAMP_NAME),
      41: makeGreenJobs(`Workflow hash ${WORKFLOW_HASH} base ${OTHER_SHA} tree ${OTHER_SHA}`),
    },
  });
  const res = decideEditReuse(stale.env, stale.deps);
  assert.equal(res.verified, true);
  assert.equal(res.matchedRunId, 50);
});

await test("rejects active runs immediately without waiting, plus merge_group, foreign runs, and bad env/checkout", () => {
  for (const runs of [
    [makeRun({ id: 43, status: "in_progress", conclusion: null })],
    [makeRun({ id: 43, status: "queued", conclusion: null }), makeRun({ id: 42 })],
  ]) {
    const h = makeHarness({ runs });
    const res = decideEditReuse(h.env, h.deps);
    assert.equal(res.verified, false);
    assert.equal(res.reason, "active run in progress");
  }
  for (const env of [
    { GITHUB_EVENT_NAME: "merge_group" },
    { GITHUB_EVENT_NAME: "push" },
    { GITHUB_EVENT_NAME: "workflow_dispatch" },
    { GITHUB_REPOSITORY: "invalid repo" },
    { GITHUB_RUN_ID: "0" },
    { GITHUB_RUN_ID: "99x" },
    { GITHUB_SHA: "short" },
    { GITHUB_EVENT_PATH: "" },
  ]) {
    const h = makeHarness({ env });
    assert.equal(decideEditReuse(h.env, h.deps).verified, false);
  }
  for (const action of ["opened", "synchronize", "reopened", "labeled"]) {
    const h = makeHarness({ event: { action, pull_request: prMeta() } });
    assert.equal(decideEditReuse(h.env, h.deps).verified, false);
  }
  for (const badRun of [
    makeRun({ id: 99 }),
    makeRun({ event: "push" }),
    makeRun({ path: ".github/workflows/other.yml" }),
    makeRun({ repository: { full_name: "fork/repo" } }),
    makeRun({ head_sha: OTHER_SHA }),
    makeRun({ head_repository: { id: 202 } }),
    makeRun({ run_attempt: 2 }),
    makeRun({ status: "unknown_status" }),
    makeRun({ conclusion: "timed_out" }),
    makeRun({ pull_requests: [] }),
    makeRun({ pull_requests: [makePrEntry({ number: 8 })] }),
    makeRun({ pull_requests: [makePrEntry({ head: { sha: OTHER_SHA, repo: { id: 101 } } })] }),
    makeRun({ pull_requests: [makePrEntry({ head: { sha: HEAD, repo: { id: 202 } } })] }),
    makeRun({
      pull_requests: [makePrEntry({ base: { sha: BASE, ref: "release", repo: { id: 101 } } })],
    }),
    makeRun({
      pull_requests: [makePrEntry({ base: { sha: BASE, ref: "main", repo: { id: 999 } } })],
    }),
  ]) {
    const h = makeHarness({ runs: [badRun] });
    assert.equal(decideEditReuse(h.env, h.deps).verified, false);
  }
  for (const parents of [
    [MERGE_SHA],
    [MERGE_SHA, DIFF_BASE],
    [MERGE_SHA, DIFF_BASE, HEAD, OTHER_SHA],
    [OTHER_SHA, DIFF_BASE, HEAD],
    [MERGE_SHA, DIFF_BASE, OTHER_SHA],
  ]) {
    const h = makeHarness({ parents });
    assert.equal(decideEditReuse(h.env, h.deps).verified, false);
  }
  const truncRuns = makeHarness({ runsResponse: { total_count: 2, workflow_runs: [makeRun()] } });
  assert.equal(decideEditReuse(truncRuns.env, truncRuns.deps).verified, false);
});

await test("handles pagination, missing job across pages, cancelled runs, metadata-only runs, and API errors", () => {
  const all = makeGreenJobs();
  const paged = makeHarness({
    jobsByRun: { 42: { total_count: all.length, pages: [all.slice(0, 1), all.slice(1)] } },
  });
  assert.equal(decideEditReuse(paged.env, paged.deps).verified, true);

  const missingJob = makeHarness({
    jobsByRun: { 42: { total_count: all.length + 1, pages: [all, []] } },
  });
  assert.equal(decideEditReuse(missingJob.env, missingJob.deps).verified, false);

  const wrongHead = makeGreenJobs().map((j) =>
    j.name === "validate" ? { ...j, head_sha: OTHER_SHA } : j,
  );
  assert.equal(
    decideEditReuse(
      makeHarness({ jobsByRun: { 42: wrongHead } }).env,
      makeHarness({ jobsByRun: { 42: wrongHead } }).deps,
    ).verified,
    false,
  );

  const withCancelled = makeHarness({
    runs: [makeRun({ id: 44, conclusion: "cancelled" }), makeRun({ id: 42 })],
  });
  assert.equal(decideEditReuse(withCancelled.env, withCancelled.deps).verified, true);
  const onlyCancelled = makeHarness({
    runs: [makeRun({ id: 44, conclusion: "cancelled" })],
    jobsByRun: {},
  });
  assert.equal(decideEditReuse(onlyCancelled.env, onlyCancelled.deps).verified, false);

  const metaJobs = [
    job("validate", "success", {
      steps: [
        step("Check prior edit reuse"),
        step(STEP_PR_BODY),
        step(STEP_RULES, "skipped"),
        step(STEP_FUZZ, "skipped"),
        step(STEP_SELECT, "skipped"),
        step(STEP_UNIT, "skipped"),
      ],
    }),
  ];
  const onlyMeta = makeHarness({ runs: [makeRun({ id: 45 })], jobsByRun: { 45: metaJobs } });
  assert.equal(decideEditReuse(onlyMeta.env, onlyMeta.deps).verified, false);

  const failedMeta = makeHarness({
    runs: [makeRun({ id: 45, conclusion: "failure" }), makeRun({ id: 42 })],
    jobsByRun: {
      45: patchValidateSteps(
        metaJobs,
        (steps) =>
          steps.map((s) => (s.name === STEP_PR_BODY ? { ...s, conclusion: "failure" } : s)),
        { conclusion: "failure" },
      ),
      42: makeGreenJobs(),
    },
  });
  const fmRes = decideEditReuse(failedMeta.env, failedMeta.deps);
  assert.equal(fmRes.verified, true);
  assert.equal(fmRes.rulesVerified, false);

  const badSkip = patchValidateSteps(
    metaJobs,
    (steps) => steps.map((s) => (s.name === STEP_FUZZ ? { ...s, conclusion: "failure" } : s)),
    { conclusion: "failure" },
  );
  const bsHarness = makeHarness({
    runs: [makeRun({ id: 45, conclusion: "failure" })],
    jobsByRun: { 45: badSkip },
  });
  assert.equal(decideEditReuse(bsHarness.env, bsHarness.deps).verified, false);

  const apiErr = makeHarness({
    ghApi() {
      throw new Error("API 500");
    },
  });
  assert.equal(decideEditReuse(apiErr.env, apiErr.deps).verified, false);
});
