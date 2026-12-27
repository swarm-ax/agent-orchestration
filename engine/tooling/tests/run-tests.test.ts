import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  classifyFailure,
  parseFlakyRecoveryArtifact,
  parseSignatures,
} from "@swarm-ax/swarmready-tools/ci-recovery";

import {
  DEFAULT_PROCESS_WEIGHT,
  EXCLUSIVE_TESTS,
  fileTimeoutMs,
  NATIVE_TESTS,
  processShard,
  processWeights,
  warnMissingProcessWeights,
} from "../run-tests.ts";
import { scratchRoot } from "../scratch-root.ts";

const runner = join(import.meta.dirname, "../run-tests.ts");
const engineRoot = join(import.meta.dirname, "../..");

void test("per-file deadlines use three times the weight with a 180 second minimum", (t) => {
  const file = "weighted.process.test.ts";
  t.after(() => processWeights.delete(file));
  assert.equal(fileTimeoutMs(file), 180_000);
  processWeights.set(file, 60);
  assert.equal(fileTimeoutMs(file), 180_000);
  processWeights.set(file, 75.5);
  assert.equal(fileTimeoutMs(file), 226_500);
});

void test("warns once for at least 30 unweighted process files", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const missing = Array.from({ length: 30 }, (_, index) => `missing-${index}.process.test.ts`);
  const weighted = [...processWeights.keys()].slice(0, 2);
  warnMissingProcessWeights([...missing.slice(1), ...weighted]);
  assert.equal(warn.mock.callCount(), 0);
  warnMissingProcessWeights([...missing, ...weighted]);
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(warn.mock.calls[0]?.arguments, [
    "warning: 30 process files lack weights in tooling/test-timing/process-weights.json",
  ]);
});

void test("the four process shards cover and balance the eligible tests", () => {
  const files = globSync("**/*.process.test.ts", {
    cwd: engineRoot,
    exclude: ["**/node_modules/**"],
  }).sort();
  const existing = new Set(files);
  const stale = [...processWeights.keys()].filter((file) => !existing.has(file));
  assert.deepEqual(stale, [], `Remove stale process weights: ${stale.join(", ")}`);
  const invalid = [...processWeights].filter(
    ([, weight]) => !Number.isFinite(weight) || weight <= 0,
  );
  assert.deepEqual(invalid, [], "Process weights must be positive finite numbers");
  // The native and exclusive groups run separately and do not need shard weights.
  const eligible = files.filter((file) => !NATIVE_TESTS.has(file) && !EXCLUSIVE_TESTS.has(file));
  const missing = eligible.filter((file) => !processWeights.has(file));
  assert.ok(
    missing.length <= eligible.length * 0.15,
    `More than 15% of process files are unweighted (${missing.length}/${eligible.length}). ` +
      "For several recent successful TypeScript merge-group runs, run " +
      "`gh run view <run-id> --log | rg '^ts-process .*process-file-duration .* [0-9]+ms$'` " +
      "and update engine/tooling/test-timing/process-weights.json with per-file medians in seconds. " +
      `Unweighted files: ${missing.join(", ")}`,
  );
  const shards = ["1/4", "2/4", "3/4", "4/4"].map((shard) => processShard(eligible, shard));
  assert.deepEqual(shards.flat().sort(), eligible);
  const counts = shards.map((shard) => shard.length);
  assert.ok(
    Math.max(...counts) - Math.min(...counts) <= 2,
    `Files per shard: ${counts.join(", ")}`,
  );

  const sums = shards.map((shardFiles) =>
    shardFiles.reduce((sum, file) => sum + (processWeights.get(file) ?? DEFAULT_PROCESS_WEIGHT), 0),
  );
  assert.ok(
    Math.max(...sums) - Math.min(...sums) <= 60,
    `Shard weights in seconds: ${sums.join(", ")}`,
  );
});

const preload = `
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
const read = fs.readFileSync;
fs.readFileSync = (path, ...options) =>
  typeof path === "string" && path.endsWith("/cpu.max") ? "max 100000" : read(path, ...options);
os.availableParallelism = () => 8;
os.getPriority = () => 0;
os.setPriority = (_pid, priority) => console.log("nice", priority);
childProcess.spawnSync = (command, args) => {
  console.log(command, ...args);
  return { status: 0 };
};
syncBuiltinESMExports();
`;

void test("local test and lint defaults preserve CI commands and explicit concurrency", (t) => {
  const cwd = mkdtempSync(join(scratchRoot(), "ao-runner-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  for (const file of ["sample.test.ts", "sample.process.test.ts"]) {
    writeFileSync(join(cwd, file), 'import { test } from "node:test"; test("sample", () => {});');
  }
  const run = (ci: string, override: string, ...args: string[]) =>
    execFileSync(
      process.execPath,
      ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, runner, ...args],
      {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          NODE_TEST_CONTEXT: undefined,
          CI: ci,
          AO_ENGINE_TEST_CONCURRENCY: override,
        },
      },
    );

  const ci = run("true", "");
  assert.match(ci, /unit tests \(1 files, concurrency 8\)/u);
  assert.match(ci, /process tests \(1 files, concurrency 4\)/u);
  assert.doesNotMatch(ci, /nice 10/u);
  const local = run("", "");
  assert.match(local, /nice 10/u);
  assert.match(local, /unit tests \(1 files, concurrency 4\)/u);
  assert.match(local, /process tests \(1 files, concurrency 2\)/u);
  const override = run("", "6");
  assert.match(override, /unit tests \(1 files, concurrency 6\)/u);
  assert.match(override, /process tests \(1 files, concurrency 6\)/u);
  assert.equal(run("true", "", "--lint"), "oxlint --deny-warnings .\n");
  assert.equal(run("", "", "--lint"), "nice 10\noxlint --deny-warnings --threads=4 .\n");
});

void test("the ledger burst waits for the other files in its shard", (t) => {
  const cwd = mkdtempSync(join(scratchRoot(), "ao-runner-burst-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  const burst = "src/commands/ledger/burst-128.process.test.ts";
  mkdirSync(join(cwd, "src/commands/ledger"), { recursive: true });
  writeFileSync(
    join(cwd, burst),
    `import assert from "node:assert/strict";
     import { existsSync } from "node:fs";
     assert.ok(existsSync("first.done") && existsSync("second.done"));`,
  );
  for (const name of ["first", "second"])
    writeFileSync(
      join(cwd, name + ".process.test.ts"),
      `import { writeFileSync } from "node:fs";
       writeFileSync(${JSON.stringify(name + ".done")}, "");`,
    );
  const output = execFileSync(process.execPath, [runner, "--group", "process", "--shard", "1/1"], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, AO_ENGINE_TEST_CONCURRENCY: "2" },
  });
  const files = [...output.matchAll(/^process-file-duration (\S+) \d+ms$/gmu)].map(
    (match) => match[1],
  );
  assert.deepEqual(
    new Set(files.slice(0, 2)),
    new Set(["first.process.test.ts", "second.process.test.ts"]),
  );
  assert.equal(files[2], burst);
});

const syntheticPressure = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const read = fs.readFileSync;
fs.readFileSync = (path, ...options) => {
  if (typeof path === "string" && (path.startsWith("/sys/fs/cgroup/") || path.startsWith("/proc/"))) {
    if (path.endsWith("/cpu.pressure") || path === "/proc/pressure/cpu") {
      if (process.env.TEST_PRESSURE === "missing") throw new Error("missing counters");
      const total = process.env.TEST_PRESSURE === "low" ? 0 : Math.floor(performance.now() * 1_000);
      return "some total=" + total;
    }
    throw new Error("no other synthetic counters");
  }
  return read(path, ...options);
};
syncBuiltinESMExports();
`;
const shortenFileTimeout = `
const schedule = globalThis.setTimeout;
globalThis.setTimeout = (callback, ms, ...args) =>
  schedule(callback, ms === 180_000 ? 3_000 : ms, ...args);
`;

function hangingFile(block: boolean): string {
  return `
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { test } from "node:test";
test("hang", async () => {
  const grandchild = spawn(process.execPath, ["-e", ${JSON.stringify(`
    process.on("SIGTERM", () => {});
    console.log("ready");
    setInterval(() => {}, 1_000);
  `)}]);
  await new Promise((ready) => grandchild.stdout.once("data", ready));
  appendFileSync(import.meta.filename + ".ready", JSON.stringify([process.ppid, process.pid, grandchild.pid]) + "\\n");
  console.log("fixture entered hang");
  ${block ? "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);" : ""}
  await new Promise((done) => grandchild.on("exit", done));
});
`;
}

function stillAlive(pid: number): boolean {
  // A killed orphan can briefly remain as a zombie while its new parent reaps it.
  const result = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  if (result.error !== undefined) throw result.error;
  return result.status === 0 && !result.stdout.trim().startsWith("Z");
}

async function startHangingFiles(t: TestContext, files: string[], timeout: boolean) {
  const cwd = mkdtempSync(join(scratchRoot(), "ao-runner-hang-"));
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  for (const file of files) writeFileSync(join(cwd, file), hangingFile(timeout));
  const args = timeout
    ? [
        "--import",
        `data:text/javascript,${encodeURIComponent(syntheticPressure + shortenFileTimeout)}`,
      ]
    : [];
  const child = spawn(process.execPath, [...args, runner, "--group", "process", "--shard", "1/1"], {
    cwd,
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, AO_ENGINE_TEST_CONCURRENCY: "2" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let closed = false;
  const status = new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      closed = true;
      resolve([code, signal]);
    });
  });
  let stderr = "";
  let stdout = "";
  const markers = files.map((file) => join(cwd, file + ".ready"));
  const pids = () =>
    markers.flatMap((path) => {
      if (!existsSync(path)) return [];
      const value = readFileSync(path, "utf8");
      return value
        .trimEnd()
        .split("\n")
        .flatMap((line) => (line.endsWith("]") ? (JSON.parse(line) as number[]) : []));
    });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  t.after(() => {
    child.kill("SIGKILL");
    for (const pid of pids()) if (stillAlive(pid)) process.kill(pid, "SIGKILL");
    rmSync(cwd, { recursive: true, force: true });
  });
  while (pids().length < files.length * 3) {
    assert.ok(!closed, `Runner exited before fixtures started:\n${stderr}${stdout}`);
    await delay(20, undefined, { signal: t.signal });
  }
  return {
    child,
    async result(deadline: AbortSignal, code: number) {
      const result = await Promise.race([
        status,
        once(deadline, "abort").then(() => deadline.throwIfAborted()),
      ]);
      assert.deepEqual(result, [code, null], stderr + stdout);
      while (pids().some(stillAlive)) {
        await delay(20, undefined, { signal: deadline });
      }
      return { stderr, stdout, pids: pids() };
    },
  };
}

const posixTest = { skip: process.platform === "win32", timeout: 17_000 };

void test(
  "a deadlock under measured pressure fails both deadlines and kills both process groups",
  { ...posixTest, skip: process.platform !== "linux" },
  async (t) => {
    const file = "hung.process.test.ts";
    const fixture = await startHangingFiles(t, [file], true);
    const { stderr, stdout, pids } = await fixture.result(AbortSignal.timeout(14_000), 1);
    assert.equal(pids.length, 6);
    assert.equal(
      [...stderr.matchAll(/test file timed out after 180000ms: hung\.process\.test\.ts/gu)].length,
      2,
    );
    assert.match(stderr, /still-running files: \["hung\.process\.test\.ts"\]/u);
    assert.match(stdout, /Retrying 1 files in isolation \(concurrency 1\)/u);
    assert.equal([...stdout.matchAll(/fixture entered hang/gu)].length, 2);
    assert.doesNotMatch(stdout, /SWARMREADY_INTERMITTENT_TEST/u);
  },
);

for (const [signal, code] of [
  ["SIGTERM", 143],
  ["SIGINT", 130],
] as const) {
  void test(
    `${signal} reports active files and kills both groups within 5 seconds`,
    posixTest,
    async (t) => {
      const files = ["first.process.test.ts", "second.process.test.ts"];
      const fixture = await startHangingFiles(t, files, false);
      const deadline = AbortSignal.timeout(5_000);
      assert.ok(fixture.child.kill(signal));
      const { stderr } = await fixture.result(deadline, code);
      assert.match(
        stderr,
        /still-running files: \["first\.process\.test\.ts","second\.process\.test\.ts"\]/u,
      );
    },
  );
}

const timeoutFixture = `
import { test } from "node:test";
import { existsSync, writeFileSync } from "node:fs";
test("slow operation", { timeout: 1_150 }, async () => {
  const marker = import.meta.filename + ".attempted";
  if (existsSync(marker)) return;
  writeFileSync(marker, "");
  await new Promise((done) => setTimeout(done, 1_250));
});
`;
const abortFixture = timeoutFixture
  .replace(
    "import { test }",
    'import { setTimeout as sleep } from "node:timers/promises"; import { test }',
  )
  .replace("{ timeout: 1_150 }", "{ timeout: 4_000 }")
  .replace(
    "await new Promise((done) => setTimeout(done, 1_250));",
    "await sleep(2_000, undefined, { signal: AbortSignal.timeout(1_150) });",
  );
const artifactFile = "swarmready-flaky-recovery.json";

function inject(t: TestContext, fixtures: readonly string[], pressure = "high") {
  const cwd = mkdtempSync(join(scratchRoot(), "ao-recovery-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  const summary = join(cwd, "summary.md");
  fixtures.forEach((source, index) =>
    writeFileSync(join(cwd, `fixture-${index}.process.test.ts`), source),
  );
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      `data:text/javascript,${encodeURIComponent(syntheticPressure)}`,
      runner,
      "--group",
      "process",
      "--shard",
      "1/1",
    ],
    {
      cwd,
      encoding: "utf8",
      timeout: 12_000,
      env: {
        ...process.env,
        NODE_TEST_CONTEXT: undefined,
        AO_ENGINE_TEST_CONCURRENCY: "4",
        TEST_PRESSURE: pressure,
        GITHUB_STEP_SUMMARY: summary,
      },
    },
  );
  assert.ifError(result.error);
  return { ...result, cwd, summary, artifact: join(cwd, artifactFile) };
}

void test(
  "isolated recovery emits an S2 artifact and pressure summary",
  { skip: process.platform !== "linux" },
  async (t) => {
    const result = inject(t, [timeoutFixture]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /Retrying 1 files in isolation \(concurrency 1\)/u);
    assert.match(
      result.stdout,
      /SWARMREADY_INTERMITTENT_TEST fixture-0\.process\.test\.ts::slow operation/u,
    );
    const pressure = /\d+ms isolated; pressure (.+)/u.exec(
      readFileSync(result.summary, "utf8"),
    )?.[1];
    assert.ok(pressure !== undefined);
    const windows = JSON.parse(pressure) as { coverage: number; cpuSome: number }[];
    assert.ok(windows.some(({ coverage, cpuSome }) => coverage >= 0.5 && cpuSome >= 0.25));
    const raw = readFileSync(result.artifact);
    assert.ok(raw.length <= 128 * 1024);
    const parsed = parseFlakyRecoveryArtifact(JSON.parse(raw.toString("utf8")));
    assert.ok(parsed.ok, parsed.reason ?? "");
    assert.deepEqual(
      parsed.artifact.entries.map(({ file, tests, triggers }) => ({ file, tests, triggers })),
      [{ file: "fixture-0.process.test.ts", tests: ["slow operation"], triggers: ["cpuSome"] }],
    );
    await assertRecorderDeduplicates(result.cwd);
  },
);

void test(
  "AbortSignal.timeout is eligible under measured pressure",
  { skip: process.platform !== "linux" },
  (t) => {
    const result = inject(t, [abortFixture]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(
      result.stdout,
      /SWARMREADY_INTERMITTENT_TEST fixture-0\.process\.test\.ts::slow operation/u,
    );
  },
);

for (const [name, fixtures, pressure, reason] of [
  [
    "mixed assertion and timeout",
    [
      timeoutFixture,
      `import assert from "node:assert/strict";
      import { test } from "node:test";
      test("assertion", () => assert.fail("Test timed out: this assertion must veto retry"));
`,
    ],
    "high",
    /functional/u,
  ],
  ["four failing files", Array<string>(4).fill(timeoutFixture), "high", /too-many-files/u],
  ["low pressure", [timeoutFixture], "low", /performance/u],
  ["missing pressure", [timeoutFixture], "missing", /unmeasured/u],
  [
    "native crash",
    [
      timeoutFixture,
      'import { test } from "node:test"; test("crash", () => process.kill(process.pid, "SIGSEGV"));',
    ],
    "high",
    /functional/u,
  ],
] as const) {
  void test(`no isolated rerun after ${name}`, { skip: process.platform !== "linux" }, (t) => {
    const result = inject(t, fixtures, pressure);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, reason);
    assert.doesNotMatch(result.stdout, /Retrying|SWARMREADY_INTERMITTENT_TEST/u);
    assert.equal(existsSync(result.artifact), false);
  });
}

async function assertRecorderDeduplicates(cwd: string) {
  execFileSync("zip", ["-X", "-q", "recovery.zip", artifactFile], { cwd });
  const archive = readFileSync(join(cwd, "recovery.zip"));
  const path = ".github/workflows/typescript.yml";
  const run = {
    id: 42,
    status: "completed",
    run_attempt: 1,
    conclusion: "success",
    event: "merge_group",
    head_repository: { full_name: "example/repo" },
    path,
    created_at: "2026-12-27T10:00:00Z",
    updated_at: "2026-12-27T10:02:00Z",
  };
  const issues: { number: number; title: string; body: string; state: string }[] = [];
  const comments: { body: string }[] = [];
  const request = (route: string, data?: { title: string; body: string }) => {
    if (route === `/actions/runs/${run.id}`) return Response.json(run);
    if (route.startsWith(`/actions/runs/${run.id}/artifacts?`))
      return Response.json({
        total_count: 1,
        artifacts: [
          {
            id: 100,
            name: "swarmready-flaky-recovery-ts-process-0-1",
            expired: false,
            size_in_bytes: archive.length,
            created_at: "2026-12-27T10:01:00Z",
          },
        ],
      });
    if (route.startsWith("/issues?")) return Response.json(issues);
    if (route.startsWith("/issues/1/comments?")) return Response.json(comments);
    if (route === "/issues" && data)
      return Response.json(issues.push({ ...data, number: 1, state: "open" }));
    if (route === "/issues/1/comments" && data) return Response.json(comments.push(data));
    throw new Error(`Unexpected S2 request ${route}`);
  };
  const entry = import.meta.resolve("@swarm-ax/swarmready-tools/ci-recovery");
  const { recover } = (await import(new URL("./github.js", entry).href)) as {
    recover: (
      options: object,
      request: (route: string) => Promise<Response>,
      logs: () => never,
      summary: (line: string) => void,
      download: () => Promise<Buffer>,
    ) => Promise<void>;
  };
  const summaries: string[] = [];
  const record = () =>
    recover(
      {
        runId: run.id,
        repository: "example/repo",
        workflowPaths: [path],
        operation: "record",
        recordGreenArtifacts: true,
      },
      (route, data?: { title: string; body: string }) => Promise.resolve(request(route, data)),
      () => assert.fail("no previous attempt logs expected"),
      (line) => {
        summaries.push(line);
      },
      () => Promise.resolve(archive),
    );
  await record();
  await record();
  assert.deepEqual(summaries, []);
  assert.deepEqual(
    issues.map(({ title }) => title),
    ["Flaky test: fixture-0.process.test.ts"],
  );
  assert.match(issues[0]?.body ?? "", /flaky-occurrence:42:1:/u);
  assert.equal(comments.length, 0);
  run.id++;
  await record();
  await record();
  assert.equal(issues.length, 1);
  assert.equal(comments.length, 1);
  assert.match(comments[0]?.body ?? "", /flaky-occurrence:43:1:/u);
}

void test("S2 recognizes Actions download timeout signatures in a failed setup step", () => {
  const signatures = parseSignatures(
    JSON.parse(
      readFileSync(
        new URL("../../../.github/swarmready/ci-recovery/signatures.json", import.meta.url),
        "utf8",
      ),
    ),
  );
  const result = classifyFailure(
    {
      complete: true,
      logs: [
        [
          "2026-12-27T10:00:00.0000000Z ##[group]Prepare all required actions",
          "2026-12-27T10:00:01.0000000Z ##[endgroup]",
          "2026-12-27T10:00:02.0000000Z ##[error]Failed to resolve action download info. The HTTP request timed out after 00:01:40.",
        ].join("\n"),
      ],
      jobSteps: [
        [
          {
            name: "Set up job",
            number: 1,
            status: "completed",
            conclusion: "timed_out",
            started_at: "2026-12-27T10:00:00Z",
            completed_at: "2026-12-27T10:00:03Z",
          },
        ],
      ],
    },
    signatures,
  );
  assert.equal(result.classification, "infrastructure", result.summary);
  assert.ok(result.signatures.includes("actions-download-info"));
});
