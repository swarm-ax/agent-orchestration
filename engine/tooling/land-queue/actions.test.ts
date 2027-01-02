import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createActions,
  failedJobs,
  observeJobs,
  scrub,
  type Job,
  type Results,
} from "./actions.ts";
import { classifyFailure } from "./classify.ts";
import { judge } from "./judge.ts";

const GREEN = {
  validate: "success",
  "typescript-unit": "success",
  typescript: "success",
  "native-engine": "success",
} as const;
const BROKEN = { ...GREEN, typescript: "failure" } as const;
const OOM = "Process completed with exit code 137.";
const job = (name: string, over: Partial<Job> = {}): Job => ({
  name,
  html_url: "https://github.test/job",
  conclusion: "failure",
  steps: [{ name: "Run unit tests", conclusion: "failure" }],
  notes: ["Process completed with exit code 1."],
  annotationsUnavailable: false,
  ...over,
});
const decide = (results: Results, jobs: Job[], infraRetries = 0) => {
  const steps = observeJobs(results, jobs);
  const decision = classifyFailure({ steps, batchSize: 2, infraRetries, nowMs: 0 });
  return "failureClass" in decision
    ? `${decision.action}:${decision.failureClass}`
    : decision.action;
};

void test("passes green suites and treats skipped or unexplained ones as infrastructure", () => {
  assert.equal(decide(GREEN, []), "pass");
  for (const result of ["skipped", "cancelled", "failure"] as const)
    assert.equal(decide({ ...GREEN, validate: result }, []), "retry-failed-jobs:infrastructure");
  assert.deepEqual(observeJobs({ typescript: "failure" }, [job("validate / validate")]), [
    { suite: "typescript", role: "suite", conclusion: "failure", infrastructure: true },
  ]);
});

void test("bisects a unit-and-gates defect that leaves the queue shards unstarted", () => {
  const jobs = [
    job("typescript / ts-unit-and-gates"),
    job("typescript / typescript", { steps: [{ name: "Run pnpm test", conclusion: "failure" }] }),
  ];
  assert.equal(observeJobs({ typescript: "failure" }, jobs).length, 1);
  assert.equal(decide({ ...GREEN, typescript: "failure" }, jobs), "bisect:functional-defect");
});

void test("bisects a real defect despite fail-fast cancelled siblings and the aggregate", () => {
  const jobs = [
    job("typescript / ts-process-queue (1/4)"),
    job("typescript / ts-process-queue (2/4)", { conclusion: "cancelled", steps: [] }),
    job("typescript / typescript", { annotationsUnavailable: true }),
  ];
  assert.equal(observeJobs({ typescript: "failure" }, jobs).length, 1);
  assert.equal(decide(BROKEN, jobs), "bisect:functional-defect");
  assert.equal(decide(BROKEN, [job("typescript / typescript")]), "bisect:functional-defect");
  const native = job("native-engine / Native engine (ubuntu-22.04)");
  const shard = job("native-engine / shard", { conclusion: "cancelled", steps: [] });
  const [seen, ...rest] = observeJobs({ "native-engine": "failure" }, [native, shard]);
  assert.deepEqual([seen?.conclusion, rest.length], ["cancelled", 0]);
});

void test("uses the behaviour runner result before judging its aggregate failure", () => {
  const results = { ...GREEN, validate: "failure" } as const;
  const required = job("validate / require-behaviour", {
    steps: [{ name: "Require the behaviour job to succeed", conclusion: "failure" }],
  });
  const behaviour = job("validate / behaviour", {
    steps: [{ name: "Replay behaviour", conclusion: "failure" }],
  });
  const cancelled = { ...behaviour, conclusion: "cancelled", steps: [], notes: [] };
  const shutdown = { ...behaviour, notes: ["The runner has received a shutdown signal."] };
  for (const interruption of [cancelled, shutdown])
    assert.equal(decide(results, [interruption, required]), "retry-failed-jobs:infrastructure");
  assert.equal(decide(results, [behaviour, required]), "bisect:functional-defect");
  assert.equal(decide(results, [required]), "bisect:functional-defect");
});

void test("treats OOM, lost runners, cancellations and uploads as retryable", () => {
  const cases: [Partial<Job>, string][] = [
    [{ notes: [OOM] }, "environment"],
    [{ notes: ["The hosted runner lost communication with the server."] }, "infrastructure"],
    [{ notes: ["The runner has received a shutdown signal."] }, "infrastructure"],
    [{ notes: ["The job was not acquired by Runner of type hosted"] }, "infrastructure"],
    [{ notes: ["No space left on device"] }, "infrastructure"],
    [{ steps: [] }, "infrastructure"],
    [{ conclusion: "cancelled" }, "infrastructure"],
    [{ steps: [{ name: "Upload validation marker", conclusion: "failure" }] }, "infrastructure"],
    [{ annotationsUnavailable: true, notes: [] }, "infrastructure"],
    [{ annotationsUnavailable: true, notes: [OOM] }, "infrastructure"],
  ];
  for (const [over, failureClass] of cases) {
    const jobs = [job("typescript / ts-bridge", over), job("typescript / typescript")];
    assert.equal(decide(BROKEN, jobs), `retry-failed-jobs:${failureClass}`);
    assert.equal(decide(BROKEN, jobs, 1), `backoff:${failureClass}`);
  }
  const upload = job("typescript / ts-bridge", {
    steps: [{ name: "Upload marker", conclusion: "failure" }],
  });
  assert.equal(observeJobs({ typescript: "failure" }, [upload])[0]?.role, "artifact-upload");
});

void test("keeps infrastructure precedence for an upload job with incomplete evidence", () => {
  const jobs = [
    job("typescript / ts-process-queue (1/4)", {
      steps: [{ name: "Upload isolated recovery evidence", conclusion: "failure" }],
      annotationsUnavailable: true,
    }),
    job("typescript / ts-bridge"),
  ];
  assert.equal(decide(BROKEN, jobs), "retry-failed-jobs:infrastructure");
  assert.equal(decide(BROKEN, jobs, 1), "backoff:infrastructure");
});

const TIMEOUT = "The job has exceeded the maximum execution time of 15m0s";
const TIMEOUTS: Partial<Job>[] = [
  { conclusion: "timed_out", notes: [] },
  { conclusion: "cancelled", notes: [TIMEOUT, "The operation was canceled."] },
];

void test("retries a step-less timeout without blaming a pull request", () => {
  const results = { ...GREEN, validate: "cancelled" } as const;
  for (const over of TIMEOUTS) {
    const hung = job("validate / validate", { ...over, steps: [] });
    assert.equal(decide(results, [hung]), "retry-failed-jobs:environment");
    assert.equal(decide(results, [hung], 1), "backoff:environment");
    const unknown = { ...hung, annotationsUnavailable: true };
    assert.equal(decide(results, [unknown]), "retry-failed-jobs:infrastructure");
    assert.equal(decide(results, [unknown], 1), "backoff:infrastructure");
    const cancelled = job("validate / shard", { conclusion: "cancelled", steps: [], notes: [] });
    const seen = observeJobs({ validate: "cancelled" }, [hung, cancelled]);
    assert.deepEqual(
      seen.map((step) => step.conclusion),
      ["timed_out"],
    );
  }
});

void test("failedJobs and judge keep step-less timed-out shards over aggregates and drop cancelled siblings", async () => {
  const aggregate = job("typescript / typescript", { html_url: "https://github.test/job/agg" });
  const cancelled = job("typescript / ts-process (3/8)", {
    html_url: "https://github.test/job/cancelled",
    conclusion: "cancelled",
    steps: [],
    notes: [],
  });
  for (const over of TIMEOUTS) {
    const timedOut = job("typescript / ts-process (2/8)", {
      ...over,
      html_url: "https://github.test/job/timeout",
      steps: [],
    });
    assert.deepEqual(failedJobs([timedOut, cancelled, aggregate]), [timedOut]);
    assert.deepEqual(failedJobs([timedOut, cancelled]), [timedOut]);
    const verdict = await judge(
      {
        actions: {
          run: () => Promise.resolve(undefined),
          badJobs: () => Promise.resolve([timedOut, cancelled, aggregate]),
        },
        now: () => 0,
      },
      {
        infraRetries: 0,
        pulls: [{ number: 1, headSha: "b".repeat(40), originalBase: "main", retargeted: false }],
      },
      {
        command: "finalize",
        runId: 1,
        runAttempt: 1,
        batchId: "b1",
        candidateSha: "a".repeat(40),
        expectedBaseSha: "",
        expectedProbeTree: "",
        prNumbers: [],
        lane: 0,
        bisectDepth: 0,
        results: BROKEN,
      },
    );
    assert.equal(verdict.jobUrl, timedOut.html_url);
    assert.deepEqual(verdict.jobs, [timedOut]);
    assert.deepEqual(verdict.failed, ["- typescript / ts-process (2/8): timed out"]);
  }
});

void test("failedJobs(jobs, suites) and judge ignore non-suite coordinator and hook jobs", async () => {
  const shard = job("typescript / ts-process-queue (1/6)", {
    id: 704,
    html_url: "https://github.test/job/704",
  });
  const timedOutShard = job("typescript / ts-process-queue (2/8)", {
    id: 902,
    html_url: "https://github.test/job/902",
    conclusion: "timed_out",
    steps: [],
    notes: [],
  });
  const hookTimeout = job("on-fail-typescript", {
    id: 905,
    html_url: "https://github.test/job/905",
    conclusion: "cancelled",
    steps: [],
    notes: [TIMEOUT, "The operation was canceled."],
  });
  const hookFailure = job("on-fail-typescript", {
    id: 906,
    html_url: "https://github.test/job/906",
  });
  const planFailure = job("plan", {
    id: 907,
    html_url: "https://github.test/job/907",
  });
  assert.deepEqual(failedJobs([hookTimeout, shard], ["typescript"]), [shard]);
  assert.deepEqual(failedJobs([hookFailure, planFailure, timedOutShard], ["typescript"]), [
    timedOutShard,
  ]);
  for (const [badJobs, expected] of [
    [[hookTimeout, shard], shard],
    [[hookFailure, planFailure, timedOutShard], timedOutShard],
  ] as const) {
    const verdict = await judge(
      {
        actions: {
          run: () => Promise.resolve(undefined),
          badJobs: () => Promise.resolve([...badJobs]),
        },
        now: () => 0,
      },
      {
        infraRetries: 0,
        pulls: [{ number: 1, headSha: "b".repeat(40), originalBase: "main", retargeted: false }],
      },
      {
        command: "finalize",
        runId: 1,
        runAttempt: 1,
        batchId: "b1",
        candidateSha: "a".repeat(40),
        expectedBaseSha: "",
        expectedProbeTree: "",
        prNumbers: [],
        lane: 0,
        bisectDepth: 0,
        results: BROKEN,
      },
    );
    assert.deepEqual(verdict.jobs, [expected]);
    assert.equal(verdict.jobUrl, expected.html_url);
  }
});

void test("bisects a step that failed before its job timed out", () => {
  const steps = [{ name: "Tests", conclusion: "failure" }];
  for (const { conclusion = null, notes = [] } of TIMEOUTS) {
    const failed = (extra: string[] = [], annotationsUnavailable = false) => {
      const over = { conclusion, steps, notes: [...notes, ...extra], annotationsUnavailable };
      return decide(BROKEN, [job("typescript / ts-bridge", over)]);
    };
    assert.equal(failed(), "bisect:functional-defect");
    assert.equal(failed([OOM]), "retry-failed-jobs:environment");
    const lost = "The hosted runner lost communication with the server.";
    assert.equal(failed([lost]), "retry-failed-jobs:infrastructure");
    assert.equal(failed([], true), "retry-failed-jobs:infrastructure");
  }
});

const raw = (id: number, name: string, conclusion: string | null) => ({
  id,
  name,
  html_url: `u${id}`,
  conclusion,
  steps: [
    { name: "Set up job", conclusion: "success" },
    { name: "Tests", conclusion: "failure" },
  ],
});
const jobList = (jobs: unknown[], total = jobs.length) =>
  Response.json({ total_count: total, jobs });
const INSTALL = "Run bash scripts/worktree-setup.sh";
const NETWORK = [
  "Error: ERR_PNPM_META_FETCH_FAIL",
  "  × installing dependencies",
  "  ╰─▶ ERR_PNPM_RESOLVING_NPM_RESOLVER_NETWORK_ERROR: Failed to fetch metadata: Connection reset by peer",
].join("\n");
const CACHE_MISS = [
  "Error: ERR_PNPM_META_FETCH_FAIL",
  "  ╰─▶ ERR_PNPM_NO_OFFLINE_META: Failed to resolve metadata in package mirror",
  "Offline install failed. Retrying with --prefer-offline.",
].join("\n");

async function dependencyJob(
  diagnostic: string,
  step = INSTALL,
  notes = ["Process completed with exit code 1."],
  jobName = "native-engine / native-linux-must-answer",
) {
  const fetched: string[] = [];
  const actions = createActions("o/r", "secret-token", (url) => {
    if (url.endsWith("/logs")) {
      fetched.push(url);
      const lines = [
        `##[group]${INSTALL}`,
        "bash scripts/worktree-setup.sh",
        "##[endgroup]",
        diagnostic,
        ...(step === INSTALL
          ? []
          : ["##[group]Run node tooling/parity/must-native.ts", "##[endgroup]"]),
        "##[error]Process completed with exit code 1.",
        "Post job cleanup.",
      ];
      return Promise.resolve(
        new Response(lines.join("\n").replaceAll(/^/gmu, "2027-01-01T11:45:54.4923706Z ")),
      );
    }
    if (url.includes("/annotations"))
      return Promise.resolve(Response.json(notes.map((message) => ({ message }))));
    return Promise.resolve(
      jobList([
        {
          ...raw(2, jobName, "failure"),
          steps: [{ name: step, conclusion: "failure" }],
        },
      ]),
    );
  });
  return { jobs: await actions.badJobs(7), fetched };
}

void test("retries terminal pnpm network errors in a failed dependency install once", async () => {
  const results = { ...GREEN, "native-engine": "failure" } as const;
  for (const message of [
    NETWORK,
    " ERR_PNPM_FETCH_503",
    "Error: ERR_PNPM_META_FETCH_FAIL GET https://registry.example/pkg: ETIMEDOUT",
  ]) {
    const { jobs, fetched } = await dependencyJob(`${CACHE_MISS}\n${message}`);
    assert.equal(decide(results, jobs), "retry-failed-jobs:infrastructure", message);
    assert.equal(decide(results, jobs, 1), "backoff:infrastructure", message);
    assert.equal(fetched.length, 1);
  }
  const { jobs, fetched } = await dependencyJob("", INSTALL, [NETWORK]);
  assert.equal(decide(results, jobs), "retry-failed-jobs:infrastructure");
  assert.equal(fetched.length, 0);
});

void test("bisects install defects and ignores pnpm diagnostics from a successful setup", async () => {
  const results = { ...GREEN, "native-engine": "failure" } as const;
  for (const message of [
    "Error: ERR_PNPM_META_FETCH_FAIL",
    "ERR_PNPM_OUTDATED_LOCKFILE",
    "ERR_PNPM_NO_MATCHING_VERSION",
    "ERR_PNPM_FETCH_404",
    "ERR_PNPM_META_FETCH_FAIL GET https://registry.example/pkg: 404 Not Found",
    `${NETWORK}\nERR_PNPM_FETCH_404`,
    "WARN GET https://registry.example/pkg error (ECONNRESET). Will retry in 10 seconds.",
  ]) {
    const { jobs } = await dependencyJob(`${CACHE_MISS}\n${message}`);
    assert.equal(decide(results, jobs), "bisect:functional-defect", message);
  }
  const { jobs, fetched } = await dependencyJob(
    `${CACHE_MISS}\n${NETWORK}\nDone in 626ms using pnpm v12.29.0`,
    "Answer must-answer rows natively",
    [NETWORK, "Process completed with exit code 1."],
  );
  assert.equal(decide(results, jobs), "bisect:functional-defect");
  assert.equal(fetched.length, 0);
});

const BUILD_JOB = "engine-build / build (linux)";
const BUILD_FAILED = { ...GREEN, "engine-build": "failure" } as const;
const NATIVE_FAILED = { ...GREEN, "native-engine": "failure" } as const;
const tarball = (code: string, cause: string) =>
  `Error: ERR_PNPM_TARBALL_${code}\n\n  × installing dependencies\n  ╰─▶ ${cause}`;

void test("engine-build keeps unknown dependency setup failures retryable", async () => {
  const { jobs } = await dependencyJob("pnpm exited with an unknown error", INSTALL, [], BUILD_JOB);
  assert.equal(decide(BUILD_FAILED, jobs), "retry-failed-jobs:infrastructure");
  assert.equal(decide(BUILD_FAILED, jobs, 1), "backoff:infrastructure");
});

void test("retries pnpm 12 tarball download errors with a network cause", async () => {
  const cases = [
    tarball("FETCH_TARBALL", "Connection reset by peer (os error 104)"),
    tarball("FETCH_TARBALL", "Truncated download: response body ended before the expected length"),
    tarball("HTTP_STATUS", "Tarball server returned HTTP 503 for https://registry.example/pkg.tgz"),
  ];
  for (const message of cases) {
    const native = await dependencyJob(message);
    assert.equal(decide(NATIVE_FAILED, native.jobs), "retry-failed-jobs:infrastructure", message);
    assert.equal(decide(NATIVE_FAILED, native.jobs, 1), "backoff:infrastructure", message);
    const build = await dependencyJob(message, INSTALL, [], BUILD_JOB);
    assert.equal(decide(BUILD_FAILED, build.jobs), "retry-failed-jobs:infrastructure", message);
  }
});

void test("only a diagnosed engine-build install defect can blame the batch", async () => {
  const cases = [
    tarball("HTTP_STATUS", "Tarball server returned HTTP 404 for https://registry.example/pkg.tgz"),
    tarball("INTEGRITY", "Tarball checksum did not match after a truncated download"),
    "ERR_PNPM_OUTDATED_LOCKFILE",
    "ERR_PNPM_NO_MATCHING_VERSION",
  ];
  for (const message of cases) {
    const native = await dependencyJob(message);
    assert.equal(decide(NATIVE_FAILED, native.jobs), "bisect:functional-defect", message);
    const build = await dependencyJob(message, INSTALL, [], BUILD_JOB);
    assert.equal(decide(BUILD_FAILED, build.jobs), "bisect:functional-defect", message);
  }
});

const next = (url: string, body: unknown[] = []) =>
  Response.json(body, { headers: { link: `<${url}>; rel="next", <${url}>; rel="last"` } });
const PAGE_2 = "https://api.github.com/repositories/1/check-runs/2/annotations?page=2";
const notices = Array.from({ length: 30 }, () => ({ message: "notice" }));

async function read(annotations: (url: string) => Response | Promise<Response>) {
  const urls: string[] = [];
  const actions = createActions("o/r", "secret-token", async (url) => {
    urls.push(url);
    if (url.includes("/annotations")) return annotations(url);
    return jobList([raw(2, "typescript / ts-bridge", "failure")]);
  });
  const jobs = await actions.badJobs(7);
  return { jobs, urls: urls.slice(1) };
}

void test("annotates only bad jobs and reads runs with authenticated requests", async () => {
  const urls: string[] = [];
  const all = ["success", "skipped", "neutral", null, "failure"].map((conclusion, id) =>
    raw(id, `validate / ${id}`, conclusion),
  );
  const actions = createActions("o/r", "secret-token", (url, init) => {
    urls.push(url.replace("https://api.github.com/repos/o/r/", ""));
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer secret-token");
    assert.ok(init.signal);
    if (url.includes("/annotations?"))
      return Promise.resolve(
        Response.json([{ path: "a.ts", annotation_level: "failure", message: "n" }]),
      );
    if (url.includes("/jobs?")) return Promise.resolve(jobList(all));
    if (url.endsWith("/404")) return Promise.resolve(new Response("", { status: 404 }));
    return Promise.resolve(Response.json({ status: "completed", run_attempt: 2 }));
  });
  assert.deepEqual(await actions.badJobs(7), [
    {
      name: "validate / 4",
      html_url: "u4",
      conclusion: "failure",
      steps: [{ name: "Tests", conclusion: "failure" }],
      notes: ["n"],
      annotations: [{ path: "a.ts", annotation_level: "failure", message: "n" }],
      id: 4,
      annotationsUnavailable: false,
    },
  ]);
  assert.deepEqual(urls, [
    "actions/runs/7/jobs?filter=latest&per_page=100",
    "check-runs/4/annotations?per_page=100",
  ]);
  assert.equal((await actions.run(7))?.run_attempt, 2);
  assert.equal(await actions.run(404), undefined);
});

void test("follows annotation links so exit 137 on page two is an OOM", async () => {
  const { jobs, urls } = await read((url) =>
    url === PAGE_2 ? Response.json([{ message: OOM }]) : next(PAGE_2, notices),
  );
  assert.equal(urls[1], PAGE_2);
  assert.equal(jobs[0]?.notes.length, 31);
  assert.equal(decide(BROKEN, jobs), "retry-failed-jobs:environment");
  const single = await read(() => Response.json(notices));
  assert.equal(decide(BROKEN, single.jobs), "bisect:functional-defect");
});

void test("accepts ten annotation pages and flags an eleventh as truncation", async () => {
  let pages = 0;
  const full = await read(() => (++pages < 10 ? next(PAGE_2) : Response.json([])));
  assert.equal(full.jobs[0]?.annotationsUnavailable, false);
  const endless = await read(() => next(PAGE_2));
  assert.equal(endless.urls.length, 10);
  assert.equal(endless.jobs[0]?.annotationsUnavailable, true);
  assert.equal(decide(BROKEN, endless.jobs), "retry-failed-jobs:infrastructure");
});

void test("missing, denied or broken annotations never blame a pull request", async () => {
  const cases: [(url: string) => Response | Promise<Response>, number][] = [
    [() => new Response("", { status: 404 }), 1],
    [() => new Response("", { status: 403 }), 1],
    [() => new Response("", { status: 422 }), 1],
    [() => new Response("", { status: 503 }), 4],
    [() => Promise.reject(new Error("socket hang up")), 4],
    [() => new Response("{"), 4],
    [() => Response.json({ message: "not a list" }), 1],
    [(url) => (url === PAGE_2 ? new Response("", { status: 404 }) : next(PAGE_2)), 2],
    [() => Response.json([], { headers: { link: 'broken; rel="next"' } }), 1],
  ];
  for (const [annotations, requests] of cases) {
    const { jobs, urls } = await read(annotations);
    assert.equal(urls.length, requests);
    assert.equal(jobs[0]?.annotationsUnavailable, true);
    assert.equal(decide(BROKEN, jobs), "retry-failed-jobs:infrastructure");
    assert.equal(decide(BROKEN, jobs, 1), "backoff:infrastructure");
  }
});

void test("never sends the token to a next link outside the GitHub API", async () => {
  for (const url of [
    "https://evil.test/annotations?page=2",
    "https://api.github.com.evil.test/annotations",
    "https://api.github.com@evil.test/annotations",
    "http://api.github.com/annotations",
  ]) {
    const { jobs, urls } = await read(() => next(url));
    assert.equal(urls.length, 1, url);
    assert.equal(jobs[0]?.annotationsUnavailable, true, url);
  }
});

void test("retries transient failures and refuses unreadable job lists", async () => {
  let calls = 0;
  const flaky = createActions("o/r", "secret-token", () => {
    calls += 1;
    if (calls === 1) return Promise.reject(new Error("reset"));
    if (calls < 4) return Promise.resolve(new Response("", { status: 502 }));
    return Promise.resolve(Response.json({ status: "queued", run_attempt: 1 }));
  });
  assert.equal((await flaky.run(7))?.status, "queued");
  assert.equal(calls, 4);
  const answering = (response: () => Response) =>
    createActions("o/r", "secret-token", () => {
      calls += 1;
      return Promise.resolve(response());
    });
  const partial = answering(() => jobList([], 101));
  await assert.rejects(partial.badJobs(7), /incomplete job list/u);
  const absent = answering(() => new Response("", { status: 404 }));
  await assert.rejects(absent.badJobs(7), /incomplete job list/u);
  calls = 0;
  const denied = answering(() => new Response("secret-token", { status: 403 }));
  await assert.rejects(denied.run(7), (error: Error) => {
    assert.match(error.message, /failed \(403\)/u);
    return !error.message.includes("secret-token");
  });
  assert.equal(calls, 1);
  const dead = createActions("o/r", "secret-token", () => Promise.reject(new Error("hang up")));
  await assert.rejects(dead.run(7), /failed \(network\)/u);
});

void test("masks passed secrets, authorization headers and token shapes", () => {
  const basic = Buffer.from("x-access-token:job-secret").toString("base64");
  const text = `git failed: AUTHORIZATION: basic ${basic} ${basic} job-secret`;
  assert.equal(
    scrub(text, ["job-secret", "", basic]),
    "git failed: AUTHORIZATION: basic *** *** ***",
  );
  assert.equal(scrub(`Authorization: Basic ${basic}`), "Authorization: Basic ***");
  assert.equal(scrub("authorization: basic eDp5"), "authorization: basic ***");
  assert.equal(scrub(`sent basic ${basic}`, [basic]), "sent basic ***");
  assert.equal(scrub(`Proxy-Authorization: BASIC ${basic}`), "Proxy-Authorization: BASIC ***");
  const prose = "Run basic interoperability checks";
  assert.equal(scrub(prose), prose);
  assert.equal(scrub("Authorization: bearer abc.def"), "Authorization: bearer ***");
  for (const token of ["ghs_1_head.pay-load.sig", "ghp_abc123", "gho_abc", "github_pat_11_ab"])
    assert.equal(scrub(`token ${token}.`), "token ***.");
  assert.equal(scrub("Bearer abc123"), "***");
  const log = "basic checks of #1 failed: Process completed with exit code 137.";
  assert.equal(scrub(log, [""]), log);
});

void test("job log tail keeps the last 256 KiB across streamed chunks", async () => {
  const chunks = ["a".repeat(180000), "b".repeat(180000), "ending"];
  const actions = createActions("o/r", "token", () =>
    Promise.resolve(
      new Response(
        new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
            controller.close();
          },
        }),
      ),
    ),
  );
  assert.equal(await actions.jobLogTail?.(3), chunks.join("").slice(-256 * 1024));
});
