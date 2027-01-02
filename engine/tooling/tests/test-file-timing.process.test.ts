import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";
import { scratchRoot } from "../scratch-root.ts";

const runner = join(import.meta.dirname, "../run-tests.ts");
const runnerModuleUrl = pathToFileURL(join(import.meta.dirname, "../run-test-files.ts")).href;
const cpuHookPath = join(import.meta.dirname, "../test-timing/cpu-hook.ts");

type ParsedTiming = {
  group: string;
  file: string;
  wallMs: number;
  cpuMs: number | null;
};

const TIMING_LINE = /^test-file-timing group=(\S+) file=(\S+) wall=(\d+)ms cpu=(?:(\d+)ms|na)$/u;

function parseTimingLines(stdout: string): ParsedTiming[] {
  const entries: ParsedTiming[] = [];
  for (const line of stdout.split(/\r?\n/u)) {
    const match = TIMING_LINE.exec(line);
    if (match === null) continue;
    entries.push({
      group: match[1] ?? "",
      file: match[2] ?? "",
      wallMs: Number(match[3]),
      cpuMs: match[4] !== undefined ? Number(match[4]) : null,
    });
  }
  return entries;
}

function runRunner(
  cwd: string,
  args: readonly string[],
  extraNodeArgs: readonly string[] = [],
  extraEnv: NodeJS.ProcessEnv = {},
) {
  const res = spawnSync(process.execPath, [...extraNodeArgs, runner, ...args], {
    cwd,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
    env: {
      ...process.env,
      NODE_TEST_CONTEXT: undefined,
      AO_VERIFY_SLOT: "0",
      AO_ENGINE_TEST_CONCURRENCY: "2",
      ...extraEnv,
    },
  });
  assert.ifError(res.error);
  return res;
}

void test(
  "process-tree CPU capture records child CPU on busy tests, low CPU on sleep tests, and avoids double-writes or stdout corruption",
  { skip: process.platform !== "linux" },
  (t) => {
    const cwd = mkdtempSync(join(scratchRoot(), "ao-cpu-capture-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    writeFileSync(join(cwd, "package.json"), '{"type":"module"}');

    writeFileSync(
      join(cwd, "burn.process.test.ts"),
      `
import { spawnSync } from "node:child_process";
import { test } from "node:test";
test("burns CPU in child process", () => {
  const child = spawnSync(
    process.execPath,
    [
      "--require",
      ${JSON.stringify(cpuHookPath)},
      "-e",
      "const end = performance.now() + 160; let x = 0; while (performance.now() < end) x += Math.sqrt(x + 1); if (x < 0) console.log(x);",
    ],
    { encoding: "utf8" },
  );
  if (child.status !== 0) throw new Error(child.stderr);
  process.stdout.write("STDOUT_SENTINEL_BURN=ok\\n");
});
`,
    );

    writeFileSync(
      join(cwd, "sleep.process.test.ts"),
      `
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
test("mostly sleeps", async () => {
  await delay(250);
  process.stdout.write("STDOUT_SENTINEL_SLEEP=ok\\n");
});
`,
    );

    const res = runRunner(cwd, ["--group", "process", "--shard", "1/1"]);
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.ok(res.stdout.includes("STDOUT_SENTINEL_BURN=ok\n"), res.stdout);
    assert.ok(res.stdout.includes("STDOUT_SENTINEL_SLEEP=ok\n"), res.stdout);

    const timings = parseTimingLines(res.stdout);
    const burnTimings = timings.filter((entry) => entry.file === "burn.process.test.ts");
    const sleepTimings = timings.filter((entry) => entry.file === "sleep.process.test.ts");
    assert.equal(burnTimings.length, 1, res.stdout);
    assert.equal(sleepTimings.length, 1, res.stdout);

    const burn = burnTimings[0];
    const sleep = sleepTimings[0];
    assert.ok(burn !== undefined && burn.cpuMs !== null, res.stdout);
    assert.ok(sleep !== undefined && sleep.cpuMs !== null, res.stdout);
    assert.ok(burn.cpuMs >= 50, `expected child CPU >= 50ms, got ${burn.cpuMs}ms`);
    assert.ok(sleep.wallMs >= 200, `expected sleep wall >= 200ms, got ${sleep.wallMs}ms`);
    assert.ok(
      sleep.cpuMs < sleep.wallMs,
      `expected sleep CPU (${sleep.cpuMs}ms) < wall (${sleep.wallMs}ms)`,
    );
  },
);

void test("all test groups emit test-file-timing while --group process preserves process-file-duration", (t) => {
  const cwd = mkdtempSync(join(scratchRoot(), "ao-all-groups-timing-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');

  const files: readonly [string, string][] = [
    [
      "sample.test.ts",
      'import { test } from "node:test"; const ref = "references/example.md"; test("unit", () => { void ref; });\n',
    ],
    ["sample.process.test.ts", 'import { test } from "node:test"; test("proc", () => {});\n'],
    ["sample.perf.test.ts", 'import { test } from "node:test"; test("perf", () => {});\n'],
    [
      "src/daemon.process.test.ts",
      'import { test } from "node:test"; const ref = "references/example.md"; test("excl", () => { void ref; });\n',
    ],
    [
      "src/core/policy-native.process.test.ts",
      'import { test } from "node:test"; test("native", () => {});\n',
    ],
  ];
  for (const [rel, source] of files) {
    const full = join(cwd, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, source);
  }

  const cases: readonly [readonly string[], readonly [string, string][], boolean][] = [
    [["--group", "unit"], [["unit", "sample.test.ts"]], false],
    [["--group", "process", "--shard", "1/1"], [["process", "sample.process.test.ts"]], true],
    [["--group", "native"], [["native", "src/core/policy-native.process.test.ts"]], false],
    [
      ["--group", "exclusive"],
      [
        ["exclusive", "sample.perf.test.ts"],
        ["exclusive", "src/daemon.process.test.ts"],
      ],
      false,
    ],
    [
      ["--group", "references"],
      [
        ["references", "sample.test.ts"],
        ["references-exclusive", "src/daemon.process.test.ts"],
      ],
      false,
    ],
  ];

  for (const [args, expectedPairs, expectProcessDuration] of cases) {
    const res = runRunner(cwd, args);
    assert.equal(res.status, 0, `${args.join(" ")}: ${res.stderr}${res.stdout}`);
    const timings = parseTimingLines(res.stdout);
    const sortPairs = (pairs: readonly [string, string][]) =>
      [...pairs].sort((a, b) =>
        a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1,
      );
    assert.deepEqual(
      sortPairs(timings.map((entry): [string, string] => [entry.group, entry.file])),
      sortPairs(expectedPairs),
      `${args.join(" ")}: unexpected timing lines in:\n${res.stdout}`,
    );
    for (const entry of timings) {
      assert.ok(entry.wallMs >= 0);
      if (process.platform === "linux") {
        assert.ok(
          entry.cpuMs !== null && entry.cpuMs >= 0,
          `${args.join(" ")}: expected Linux cpuMs for ${entry.file}, got ${String(entry.cpuMs)}`,
        );
      } else {
        assert.equal(entry.cpuMs, null);
      }
    }
    const durationMatches = [...res.stdout.matchAll(/^process-file-duration (\S+) (\d+)ms$/gmu)];
    if (expectProcessDuration) {
      assert.equal(durationMatches.length, 1, res.stdout);
      assert.equal(durationMatches[0]?.[1], "sample.process.test.ts");
    } else {
      assert.equal(durationMatches.length, 0, res.stdout);
    }
  }
});

void test("missing /proc/self/stat emits cpu=na without failing or emitting fake 0ms", (t) => {
  const cwd = mkdtempSync(join(scratchRoot(), "ao-cpu-missing-proc-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  writeFileSync(
    join(cwd, "unit.test.ts"),
    'import { test } from "node:test"; test("ok", () => {});\n',
  );
  const blockProcStat = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const realRead = fs.readFileSync;
fs.readFileSync = (path, ...rest) => {
  if (path === "/proc/self/stat") {
    const err = new Error("ENOENT");
    err.code = "ENOENT";
    throw err;
  }
  return realRead(path, ...rest);
};
syncBuiltinESMExports();
`;
  const res = runRunner(
    cwd,
    ["--group", "unit"],
    ["--import", `data:text/javascript,${encodeURIComponent(blockProcStat)}`],
  );
  assert.equal(res.status, 0, res.stderr + res.stdout);
  const timings = parseTimingLines(res.stdout);
  assert.equal(timings.length, 1, res.stdout);
  const [timing] = timings;
  assert.ok(timing !== undefined, res.stdout);
  assert.equal(timing.group, "unit");
  assert.equal(timing.file, "unit.test.ts");
  assert.equal(timing.cpuMs, null);
  assert.match(res.stdout, /^test-file-timing group=unit file=unit\.test\.ts wall=\d+ms cpu=na$/mu);
});

void test(
  "timed-out test emits cpu=na and gives actionable non-bypassing guidance instead of weights.d advice",
  { skip: process.platform === "win32", timeout: 15_000 },
  (t) => {
    const dir = mkdtempSync(join(scratchRoot(), "ao-timeout-guidance-"));
    const scratch = join(dir, "scratch");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    const file = join(dir, "hang.test.ts");
    const summaryPath = join(dir, "summary.json");
    writeFileSync(
      file,
      `
import { test } from "node:test";
test("hangs", () => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
});
`,
    );
    const probePath = join(dir, "probe.ts");
    writeFileSync(
      probePath,
      `
import { writeFileSync } from "node:fs";
import { TestFiles } from ${JSON.stringify(runnerModuleUrl)};
const runner = new TestFiles({ ...process.env }, ${JSON.stringify(scratch)}, () => 300);
const results = await runner.run([${JSON.stringify(file)}], 1, false, false, false, true, undefined, "unit");
writeFileSync(${JSON.stringify(summaryPath)}, JSON.stringify(results));
`,
    );
    const env = { ...process.env };
    Reflect.deleteProperty(env, "NODE_TEST_CONTEXT");
    const probe = spawnSync(process.execPath, [probePath], {
      cwd: dir,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
      env,
    });
    assert.ifError(probe.error);
    assert.equal(probe.status, 1, probe.stderr + probe.stdout);
    assert.match(probe.stderr, /test file timed out after 300ms:/u);
    assert.doesNotMatch(
      probe.stderr,
      /add its weight in engine\/tooling\/test-timing\/weights\.d/u,
    );
    assert.doesNotMatch(probe.stderr, /legitimately takes > 60s/u);
    assert.match(probe.stderr, /split the test file/u);
    assert.match(probe.stderr, /do not add or raise weights\.d/u);
    const results = JSON.parse(readFileSync(summaryPath, "utf8")) as {
      failed: boolean;
      cpuMs?: number | null;
    }[];
    const [first] = results;
    assert.ok(first !== undefined);
    assert.equal(first.failed, true);
    assert.equal(first.cpuMs ?? null, null);
    const timings = parseTimingLines(probe.stdout);
    assert.equal(timings.length, 1, probe.stdout);
    const [timing] = timings;
    assert.ok(timing !== undefined, probe.stdout);
    assert.equal(timing.group, "unit");
    assert.equal(timing.file, file);
    assert.equal(timing.cpuMs, null);
  },
);

void test(
  "worker_threads.Worker exit never writes partial CPU readings before main thread exits or is SIGKILLed",
  { skip: process.platform !== "linux" },
  (t) => {
    const cwd = mkdtempSync(join(scratchRoot(), "ao-worker-thread-cpu-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
    const sigkillMarker = join(cwd, "sigkill-marker.json");
    const cleanMarker = join(cwd, "clean-marker.json");

    writeFileSync(
      join(cwd, "worker-sigkill.test.ts"),
      `
import { existsSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
test("worker exits early then main thread receives SIGKILL", async () => {
  const worker = new Worker(
    "const end = performance.now() + 60; let x = 0; while (performance.now() < end) x += Math.sqrt(x + 1); if (x < 0) console.log(x);",
    { eval: true },
  );
  await new Promise((done, fail) => {
    worker.once("exit", done);
    worker.once("error", fail);
  });
  const outputPath = process.env.AO_TEST_CPU_OUTPUT ?? "";
  writeFileSync(
    ${JSON.stringify(sigkillMarker)},
    JSON.stringify({ outputPath, existedAfterWorkerExit: outputPath !== "" && existsSync(outputPath) }),
  );
  process.kill(process.pid, "SIGKILL");
});
`,
    );

    const sigkillRes = runRunner(cwd, ["--group", "unit"]);
    assert.notEqual(sigkillRes.status, 0, sigkillRes.stderr + sigkillRes.stdout);
    const sigkillObserved = JSON.parse(readFileSync(sigkillMarker, "utf8")) as {
      outputPath: string;
      existedAfterWorkerExit: boolean;
    };
    assert.notEqual(sigkillObserved.outputPath, "");
    assert.equal(
      sigkillObserved.existedAfterWorkerExit,
      false,
      "Worker thread must not write AO_TEST_CPU_OUTPUT on worker exit",
    );
    const sigkillTimings = parseTimingLines(sigkillRes.stdout);
    assert.equal(sigkillTimings.length, 1, sigkillRes.stdout);
    const [sigkillTiming] = sigkillTimings;
    assert.ok(sigkillTiming !== undefined, sigkillRes.stdout);
    assert.equal(sigkillTiming.file, "worker-sigkill.test.ts");
    assert.equal(sigkillTiming.cpuMs, null, `expected cpu=na on SIGKILL, got ${sigkillRes.stdout}`);

    rmSync(join(cwd, "worker-sigkill.test.ts"));
    writeFileSync(
      join(cwd, "worker-clean.test.ts"),
      `
import { existsSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
test("worker exits early then main thread burns CPU and exits cleanly", async () => {
  const worker = new Worker(
    "const end = performance.now() + 40; let x = 0; while (performance.now() < end) x += Math.sqrt(x + 1); if (x < 0) console.log(x);",
    { eval: true },
  );
  await new Promise((done, fail) => {
    worker.once("exit", done);
    worker.once("error", fail);
  });
  const outputPath = process.env.AO_TEST_CPU_OUTPUT ?? "";
  writeFileSync(
    ${JSON.stringify(cleanMarker)},
    JSON.stringify({ outputPath, existedAfterWorkerExit: outputPath !== "" && existsSync(outputPath) }),
  );
  const end = performance.now() + 140;
  let acc = 0;
  while (performance.now() < end) acc += Math.sqrt(acc + 1);
  if (acc < 0) console.log(acc);
});
`,
    );

    const cleanRes = runRunner(cwd, ["--group", "unit"]);
    assert.equal(cleanRes.status, 0, cleanRes.stderr + cleanRes.stdout);
    const cleanObserved = JSON.parse(readFileSync(cleanMarker, "utf8")) as {
      outputPath: string;
      existedAfterWorkerExit: boolean;
    };
    assert.equal(cleanObserved.existedAfterWorkerExit, false);
    const cleanTimings = parseTimingLines(cleanRes.stdout);
    assert.equal(cleanTimings.length, 1, cleanRes.stdout);
    const [cleanTiming] = cleanTimings;
    assert.ok(cleanTiming !== undefined, cleanRes.stdout);
    assert.equal(cleanTiming.file, "worker-clean.test.ts");
    assert.ok(
      cleanTiming.cpuMs !== null && cleanTiming.cpuMs >= 100,
      `expected full main+worker CPU >= 100ms, got ${String(cleanTiming.cpuMs)}`,
    );
  },
);

void test(
  "non-capture native timeout emits test-file-timing cpu=na for the timed-out file and suppresses cancelled siblings",
  { skip: process.platform === "win32", timeout: 15_000 },
  (t) => {
    const dir = mkdtempSync(join(scratchRoot(), "ao-native-timeout-sibling-"));
    const scratch = join(dir, "scratch");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    const slowFile = join(dir, "slow-native.process.test.ts");
    const siblingFile = join(dir, "sibling-native.process.test.ts");
    const blockSource = `
import { test } from "node:test";
test("blocks", () => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
});
`;
    writeFileSync(slowFile, blockSource);
    writeFileSync(siblingFile, blockSource);
    const probePath = join(dir, "probe.ts");
    writeFileSync(
      probePath,
      `
import { TestFiles } from ${JSON.stringify(runnerModuleUrl)};
const runner = new TestFiles(
  { ...process.env },
  ${JSON.stringify(scratch)},
  (file) => (file === ${JSON.stringify(slowFile)} ? 400 : 10_000),
);
await runner.run(
  [${JSON.stringify(slowFile)}, ${JSON.stringify(siblingFile)}],
  2,
  false,
  false,
  false,
  true,
  undefined,
  "native",
);
`,
    );
    const env = { ...process.env };
    Reflect.deleteProperty(env, "NODE_TEST_CONTEXT");
    const probe = spawnSync(process.execPath, [probePath], {
      cwd: dir,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
      env,
    });
    assert.ifError(probe.error);
    assert.equal(probe.status, 1, probe.stderr + probe.stdout);
    const timings = parseTimingLines(probe.stdout);
    assert.equal(
      timings.length,
      1,
      `expected exactly one timing line for timed-out file, got:\n${probe.stdout}`,
    );
    const [timing] = timings;
    assert.ok(timing !== undefined, probe.stdout);
    assert.equal(timing.group, "native");
    assert.equal(timing.file, slowFile);
    assert.equal(timing.cpuMs, null);
    assert.equal(
      timings.some((entry) => entry.file === siblingFile),
      false,
      `cancelled sibling must not emit test-file-timing:\n${probe.stdout}`,
    );
  },
);
