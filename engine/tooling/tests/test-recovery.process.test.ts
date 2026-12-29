import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  classifyFailure,
  parseFlakyRecoveryArtifact,
  parseSignatures,
} from "@swarm-ax/swarmready-tools/ci-recovery";

import { scratchRoot } from "../scratch-root.ts";
import failureReporter, { type FailureEvent } from "../test-failure-reporter.ts";

const runner = join(import.meta.dirname, "../run-tests.ts");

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
// A file deadline expires once its attempt has reported ready, however long the start takes.
const shortenFileTimeout = `
import { existsSync as present, readFileSync as text } from "node:fs";
const schedule = globalThis.setTimeout;
let expired = 0;
globalThis.setTimeout = (callback, ms, ...args) => {
  if (ms !== 180_000) return schedule(callback, ms, ...args);
  let since = 0;
  const poll = setInterval(() => {
    const marker = "hung.process.test.ts.ready";
    const ready = present(marker) ? text(marker, "utf8").split("]\\n").length - 1 : 0;
    if (ready <= expired) return;
    // The coordinator still has to read what the fixture printed before it is stopped.
    since ||= Date.now();
    if (Date.now() - since < 2_000) return;
    expired += 1;
    clearInterval(poll);
    callback(...args);
  }, 20);
  return poll;
};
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
  console.log("fixture entered hang");
  appendFileSync(import.meta.filename + ".ready", JSON.stringify([process.ppid, process.pid, grandchild.pid]) + "\\n");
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
    env: {
      ...process.env,
      NODE_TEST_CONTEXT: undefined,
      AO_ENGINE_TEST_CONCURRENCY: "2",
      AO_VERIFY_SLOT: "0",
    },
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
const directAbortFixture = timeoutFixture
  .replace("{ timeout: 1_150 }", "{ timeout: 4_000 }")
  .replace("await new Promise", "const signal = AbortSignal.timeout(1_150); await new Promise")
  .replace("1_250));", "1_250)); signal.throwIfAborted();");
const fetchTimeoutFixture = timeoutFixture
  .replace(
    "import { test }",
    'import { createServer } from "node:http"; import { once } from "node:events"; import { test }',
  )
  .replace("{ timeout: 1_150 }", "{ timeout: 4_000 }")
  .replace(
    "await new Promise((done) => setTimeout(done, 1_250));",
    `
    const server = createServer((_request, _response) => {
      // Leave the response open until the fetch deadline expires.
    });
    server.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      await fetch("http://127.0.0.1:" + server.address().port, { signal: AbortSignal.timeout(1_150) });
    } finally {
      server.close();
      server.closeAllConnections();
    }
  `,
  );
const sqliteBusyFixture = timeoutFixture
  .replace("import { test }", 'import { DatabaseSync } from "node:sqlite"; import { test }')
  .replace("{ timeout: 1_150 }", "{ timeout: 4_000 }")
  .replace(
    "await new Promise((done) => setTimeout(done, 1_250));",
    `
    const writer = new DatabaseSync("fixture.sqlite");
    const contender = new DatabaseSync("fixture.sqlite");
    writer.exec("CREATE TABLE counter(value); BEGIN IMMEDIATE");
    contender.exec("PRAGMA busy_timeout = 1150; INSERT INTO counter VALUES (1)");
  `,
  );
const artifactFile = "swarmready-flaky-recovery.json";

async function inject(
  t: TestContext,
  fixtures: readonly string[],
  pressure = "high",
  group: "process" | "unit" = "process",
  concurrency = "4",
  extraPreload = "",
) {
  const cwd = mkdtempSync(join(scratchRoot(), "ao-recovery-"));
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  const summary = join(cwd, "summary.md");
  const suffix = group === "process" ? ".process.test.ts" : ".test.ts";
  fixtures.forEach((source, index) =>
    writeFileSync(join(cwd, `fixture-${index}${suffix}`), source),
  );
  const groupArgs =
    group === "process" ? ["--group", "process", "--shard", "1/1"] : ["--group", "unit"];
  const child = spawn(
    process.execPath,
    [
      "--import",
      `data:text/javascript,${encodeURIComponent(syntheticPressure + extraPreload)}`,
      runner,
      ...groupArgs,
    ],
    {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      signal: AbortSignal.timeout(20_000),
      env: {
        ...process.env,
        NODE_TEST_CONTEXT: undefined,
        AO_ENGINE_TEST_CONCURRENCY: concurrency,
        AO_VERIFY_SLOT: "0",
        TEST_PRESSURE: pressure,
        GITHUB_STEP_SUMMARY: summary,
      },
    },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code));
  });
  t.after(() => {
    child.kill("SIGKILL");
    const pidFile = join(cwd, "detached.pid");
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0 && stillAlive(pid)) process.kill(pid, "SIGKILL");
    }
    rmSync(cwd, { recursive: true, force: true });
  });
  const status = await closed;
  return { status, stdout, stderr, cwd, summary, artifact: join(cwd, artifactFile) };
}

void test("process recovery and signal handling", { concurrency: 4 }, async (suite) => {
  await Promise.all([
    suite.test(
      "functional failure stops early without launching remaining files and preserves output",
      { skip: process.platform !== "linux" },
      async (t) => {
        const result = await inject(
          t,
          [
            'import assert from "node:assert/strict"; import { test } from "node:test"; test("boom", () => assert.fail("boom-marker"));\n',
            'import { writeFileSync } from "node:fs"; import { test } from "node:test"; test("b", () => writeFileSync("b.ran", "1"));\n',
            'import { writeFileSync } from "node:fs"; import { test } from "node:test"; test("c", () => writeFileSync("c.ran", "1"));\n',
          ],
          "high",
          "process",
          "1",
        );
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(result.stderr, /test file failed: fixture-0\.process\.test\.ts \(1\)/u);
        assert.match(result.stderr, /test recovery: functional/u);
        assert.match(result.stdout + result.stderr, /boom-marker/u);
        assert.doesNotMatch(result.stderr, /test file failed: fixture-[12]\.process\.test\.ts/u);
        assert.equal(existsSync(join(result.cwd, "b.ran")), false);
        assert.equal(existsSync(join(result.cwd, "c.ran")), false);
      },
    ),
    suite.test(
      "crashed exit code 2 stops early without launching remaining files",
      { skip: process.platform !== "linux" },
      async (t) => {
        const result = await inject(
          t,
          [
            "process.exit(2);\n",
            'import { writeFileSync } from "node:fs"; import { test } from "node:test"; test("b", () => writeFileSync("b.ran", "1"));\n',
          ],
          "high",
          "process",
          "1",
        );
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(result.stderr, /test file failed: fixture-0\.process\.test\.ts \(1\)/u);
        assert.match(result.stderr, /test recovery: functional \(process-exit-crashed\)/u);
        assert.doesNotMatch(result.stderr, /test file failed: fixture-1\.process\.test\.ts/u);
        assert.equal(existsSync(join(result.cwd, "b.ran")), false);
      },
    ),
    suite.test(
      "functional failure drains in-flight sibling so t.after cleans up detached descendants",
      { skip: process.platform !== "linux" },
      async (t) => {
        const result = await inject(
          t,
          [
            'import assert from "node:assert/strict"; import { existsSync } from "node:fs"; import { test } from "node:test"; test("fail", async () => { while (!existsSync("detached.pid")) await new Promise((r) => setTimeout(r, 20)); assert.fail("drain-sibling-marker"); });\n',
            'import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs"; import { test } from "node:test"; test("sibling", async (t) => { const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000)"], { detached: true, stdio: "ignore" }); gc.unref(); writeFileSync("detached.pid", String(gc.pid)); t.after(() => { writeFileSync("after.ran", "1"); try { process.kill(-gc.pid, "SIGKILL"); } catch {} }); await new Promise((r) => setTimeout(r, 400)); });\n',
            'import { writeFileSync } from "node:fs"; import { test } from "node:test"; test("c", () => writeFileSync("c.ran", "1"));\n',
          ],
          "high",
          "process",
          "2",
        );
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(result.stderr, /test file failed: fixture-0\.process\.test\.ts \(1\)/u);
        assert.match(result.stdout + result.stderr, /drain-sibling-marker/u);
        assert.doesNotMatch(result.stderr, /test file failed: fixture-[12]\.process\.test\.ts/u);
        assert.equal(existsSync(join(result.cwd, "c.ran")), false);
        assert.equal(existsSync(join(result.cwd, "after.ran")), true);
        const detachedPid = Number(readFileSync(join(result.cwd, "detached.pid"), "utf8").trim());
        assert.equal(stillAlive(detachedPid), false, `detached pid ${detachedPid} leaked`);
      },
    ),
    suite.test(
      "contention timeout drains remaining files and still recovers in isolation",
      { skip: process.platform !== "linux" },
      async (t) => {
        const result = await inject(
          t,
          [
            timeoutFixture,
            'import { writeFileSync } from "node:fs"; import { test } from "node:test"; test("b", () => writeFileSync("b.ran", "1"));\n',
          ],
          "high",
          "process",
          "1",
        );
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.equal(existsSync(join(result.cwd, "b.ran")), true);
        assert.match(result.stdout, /Retrying 1 files in isolation \(concurrency 1\)/u);
        assert.match(
          result.stdout,
          /SWARMREADY_INTERMITTENT_TEST fixture-0\.process\.test\.ts::slow operation/u,
        );
      },
    ),
    suite.test(
      "a deadlock under measured pressure fails both deadlines and kills both process groups",
      // Both attempts start a runtime and a grandchild, which takes long on a loaded host.
      { timeout: 90_000, skip: process.platform !== "linux" },
      async (t) => {
        const file = "hung.process.test.ts";
        const fixture = await startHangingFiles(t, [file], true);
        const { stderr, stdout, pids } = await fixture.result(AbortSignal.timeout(80_000), 1);
        assert.equal(pids.length, 6);
        assert.equal(
          [...stderr.matchAll(/test file timed out after 180000ms: hung\.process\.test\.ts/gu)]
            .length,
          2,
        );
        assert.match(stderr, /still-running files: \["hung\.process\.test\.ts"\]/u);
        assert.match(stdout, /Retrying 1 files in isolation \(concurrency 1\)/u);
        assert.equal([...stdout.matchAll(/fixture entered hang/gu)].length, 2);
        assert.doesNotMatch(stdout, /SWARMREADY_INTERMITTENT_TEST/u);
      },
    ),
    ...(
      [
        ["SIGTERM", 143],
        ["SIGINT", 130],
      ] as const
    ).map(([signal, code]) =>
      suite.test(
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
      ),
    ),
    suite.test(
      "isolated recovery emits an S2 artifact and pressure summary",
      { skip: process.platform !== "linux" },
      async (t) => {
        const result = await inject(t, [timeoutFixture]);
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
    ),
    ...(
      [
        ["an AbortError caused by AbortSignal.timeout", abortFixture],
        ["a direct AbortSignal.timeout DOMException", directAbortFixture],
        ["a loopback fetch AbortSignal.timeout", fetchTimeoutFixture],
        ["a node:sqlite SQLITE_BUSY error", sqliteBusyFixture],
      ] as const
    ).map(([failure, fixture]) =>
      suite.test(
        `${failure} is eligible under measured pressure`,
        { skip: process.platform !== "linux" },
        async (t) => {
          const result = await inject(t, [fixture]);
          assert.equal(result.status, 0, result.stdout + result.stderr);
          assert.match(
            result.stdout,
            /SWARMREADY_INTERMITTENT_TEST fixture-0\.process\.test\.ts::slow operation/u,
          );
        },
      ),
    ),
    ...(
      [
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
        [
          "timeout and failing top-level after hook in the same file",
          [
            timeoutFixture.replace("import { test }", "import { after, test }").replace(
              'test("slow operation"',
              `
      if (!existsSync(import.meta.filename + ".attempted"))
        after(() => { throw new Error("top-level cleanup failed"); });
      test("slow operation"`,
            ),
          ],
          "high",
          /functional/u,
        ],
        [
          "an ordinary Error with fetch's timeout message",
          [
            timeoutFixture
              .replace("{ timeout: 1_150 }", "{ timeout: 4_000 }")
              .replace(
                "1_250));",
                '1_250)); throw new Error("The operation was aborted due to timeout");',
              ),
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
      ] as const
    ).map(([name, fixtures, pressure, reason]) =>
      suite.test(
        `no isolated rerun after ${name}`,
        { skip: process.platform !== "linux" },
        async (t) => {
          const result = await inject(t, fixtures, pressure);
          assert.equal(result.status, 1, result.stdout + result.stderr);
          assert.match(result.stderr, reason);
          assert.doesNotMatch(result.stdout, /Retrying|SWARMREADY_INTERMITTENT_TEST/u);
          assert.equal(existsSync(result.artifact), false);
        },
      ),
    ),
    suite.test(
      "unit group timeout under high pressure recovers and emits artifact and summary",
      { skip: process.platform !== "linux" },
      async (t) => {
        const result = await inject(t, [timeoutFixture], "high", "unit");
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.match(result.stdout, /Retrying 1 files in isolation \(concurrency 1\)/u);
        assert.match(
          result.stdout,
          /SWARMREADY_INTERMITTENT_TEST fixture-0\.test\.ts::slow operation/u,
        );
        assert.match(readFileSync(result.summary, "utf8"), /### Isolated test recovery/u);
        const raw = readFileSync(result.artifact);
        assert.ok(raw.length <= 128 * 1024);
        const parsed = parseFlakyRecoveryArtifact(JSON.parse(raw.toString("utf8")));
        assert.ok(parsed.ok, parsed.reason ?? "");
        assert.deepEqual(
          parsed.artifact.entries.map(({ file, tests, triggers }) => ({ file, tests, triggers })),
          [{ file: "fixture-0.test.ts", tests: ["slow operation"], triggers: ["cpuSome"] }],
        );
      },
    ),
    suite.test(
      "unit group isolated retry taking 5s keeps the 12s default performance-margin threshold",
      { skip: process.platform !== "linux" },
      async (t) => {
        const isolatedFiveSeconds = `
import childProcess from "node:child_process";
let offset = 0;
const realNow = performance.now.bind(performance);
performance.now = () => realNow() + offset;
const realSpawn = childProcess.spawn;
childProcess.spawn = (...args) => {
  const child = realSpawn(...args);
  if (fs.existsSync("fixture-0.test.ts.attempted")) {
    child.prependOnceListener("close", () => {
      offset += 5_000;
    });
  }
  return child;
};
syncBuiltinESMExports();
`;
        const result = await inject(t, [timeoutFixture], "high", "unit", "4", isolatedFiveSeconds);
        assert.equal(result.status, 0, result.stdout + result.stderr);
        const parsed = parseFlakyRecoveryArtifact(
          JSON.parse(readFileSync(result.artifact, "utf8")),
        );
        assert.ok(parsed.ok, parsed.reason ?? "");
        const [entry] = parsed.artifact.entries;
        assert.ok(entry !== undefined);
        assert.ok(entry.isolatedDurationMs !== null);
        assert.ok(
          entry.isolatedDurationMs >= 5_000 && entry.isolatedDurationMs < 12_000,
          `expected isolated duration around 5000ms, got ${entry.isolatedDurationMs}`,
        );
        assert.equal(entry.performanceMarginWarning, false);
        assert.doesNotMatch(readFileSync(result.summary, "utf8"), /performance-margin/u);
      },
    ),
    suite.test(
      "unit group nested subtest timeout under high pressure recovers without rollup veto",
      { skip: process.platform !== "linux" },
      async (t) => {
        const nestedFixture = `
import { test } from "node:test";
import { existsSync, writeFileSync } from "node:fs";
test("parent suite", async (t) => {
  await t.test("nested slow op", { timeout: 1_150 }, async () => {
    const marker = import.meta.filename + ".attempted";
    if (existsSync(marker)) return;
    writeFileSync(marker, "");
    await new Promise((done) => setTimeout(done, 1_250));
  });
});
`;
        const result = await inject(t, [nestedFixture], "high", "unit");
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.match(result.stdout, /Retrying 1 files in isolation \(concurrency 1\)/u);
        assert.match(
          result.stdout,
          /SWARMREADY_INTERMITTENT_TEST fixture-0\.test\.ts::nested slow op/u,
        );
        const parsed = parseFlakyRecoveryArtifact(
          JSON.parse(readFileSync(result.artifact, "utf8")),
        );
        assert.ok(parsed.ok, parsed.reason ?? "");
        assert.deepEqual(
          parsed.artifact.entries.map(({ file, tests }) => ({ file, tests })),
          [{ file: "fixture-0.test.ts", tests: ["nested slow op"] }],
        );
      },
    ),
    suite.test(
      "unit group timeout under low pressure does not retry",
      { skip: process.platform !== "linux" },
      async (t) => {
        const result = await inject(t, [timeoutFixture], "low", "unit");
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(result.stderr, /performance/u);
        assert.doesNotMatch(result.stdout, /Retrying|SWARMREADY_INTERMITTENT_TEST/u);
        assert.equal(existsSync(result.artifact), false);
      },
    ),
    suite.test(
      "unit group non-timeout functional failure under high pressure does not retry",
      { skip: process.platform !== "linux" },
      async (t) => {
        const epipeFixture = `
import { test } from "node:test";
test("broken pipe", () => {
  const error = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
  throw error;
});
`;
        const result = await inject(t, [epipeFixture], "high", "unit");
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(result.stderr, /functional/u);
        assert.doesNotMatch(result.stdout, /Retrying|SWARMREADY_INTERMITTENT_TEST/u);
        assert.equal(existsSync(result.artifact), false);
      },
    ),
    suite.test(
      "unit group persistent timeout fails without artifact",
      { skip: process.platform !== "linux" },
      async (t) => {
        const persistentFixture = `
import { test } from "node:test";
test("always slow", { timeout: 1_150 }, async () => {
  await new Promise((done) => setTimeout(done, 1_250));
});
`;
        const result = await inject(t, [persistentFixture], "high", "unit");
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(result.stdout, /Retrying 1 files in isolation \(concurrency 1\)/u);
        assert.doesNotMatch(result.stdout, /SWARMREADY_INTERMITTENT_TEST/u);
        assert.equal(existsSync(result.artifact), false);
      },
    ),
    ...(
      [
        [
          "uncaughtException",
          `setTimeout(() => { throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" }); }, 10);`,
        ],
        [
          "unhandledRejection",
          `setTimeout(() => { void Promise.reject(new Error("late boom")); }, 10);`,
        ],
      ] as const
    ).map(([event, trigger]) =>
      suite.test(
        `unit group late ${event} alongside high-pressure timeout does not recover`,
        { skip: process.platform !== "linux" },
        async (t) => {
          const fixture = `
import { test } from "node:test";
import { existsSync, writeFileSync } from "node:fs";
test("passes then fails late", () => {
  const marker = import.meta.filename + ".late";
  if (existsSync(marker)) return;
  writeFileSync(marker, "");
  ${trigger}
});
test("slow operation", { timeout: 1_150 }, async () => {
  const marker = import.meta.filename + ".attempted";
  if (existsSync(marker)) return;
  writeFileSync(marker, "");
  await new Promise((done) => setTimeout(done, 1_250));
});
`;
          const result = await inject(t, [fixture], "high", "unit");
          assert.equal(result.status, 1, result.stdout + result.stderr);
          assert.match(result.stderr, /functional/u);
          assert.doesNotMatch(result.stdout, /Retrying|SWARMREADY_INTERMITTENT_TEST/u);
          assert.equal(existsSync(result.artifact), false);
        },
      ),
    ),
    suite.test(
      "unit group late async error from before hook alongside high-pressure timeout does not recover",
      { skip: process.platform !== "linux" },
      async (t) => {
        const fixture = `
import { before, test } from "node:test";
import { existsSync, writeFileSync } from "node:fs";
before(() => {
  const marker = import.meta.filename + ".late";
  if (existsSync(marker)) return;
  writeFileSync(marker, "");
  setTimeout(() => { throw Object.assign(new Error("write EPIPE"), { code: "EPIPE" }); }, 10);
});
test("slow operation", { timeout: 1_150 }, async () => {
  const marker = import.meta.filename + ".attempted";
  if (existsSync(marker)) return;
  writeFileSync(marker, "");
  await new Promise((done) => setTimeout(done, 1_250));
});
`;
        const result = await inject(t, [fixture], "high", "unit");
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(result.stderr, /functional/u);
        assert.doesNotMatch(result.stdout, /Retrying|SWARMREADY_INTERMITTENT_TEST/u);
        assert.equal(existsSync(result.artifact), false);
      },
    ),
    suite.test(
      "unit group late module-level async error alongside high-pressure timeout does not recover",
      { skip: process.platform !== "linux" },
      async (t) => {
        const fixture = `
import { test } from "node:test";
import { existsSync, writeFileSync } from "node:fs";
if (!existsSync(import.meta.filename + ".late")) {
  writeFileSync(import.meta.filename + ".late", "");
  setTimeout(() => { throw Object.assign(new Error("module EPIPE"), { code: "EPIPE" }); }, 10);
}
test("slow operation", { timeout: 1_150 }, async () => {
  const marker = import.meta.filename + ".attempted";
  if (existsSync(marker)) return;
  writeFileSync(marker, "");
  await new Promise((done) => setTimeout(done, 1_250));
});
`;
        const result = await inject(t, [fixture], "high", "unit");
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(result.stderr, /functional/u);
        assert.doesNotMatch(result.stdout, /Retrying|SWARMREADY_INTERMITTENT_TEST/u);
        assert.equal(existsSync(result.artifact), false);
      },
    ),
    suite.test(
      "unit group benign diagnostic alongside high-pressure timeout still recovers",
      { skip: process.platform !== "linux" },
      async (t) => {
        const fixture = `
import { test } from "node:test";
import { existsSync, writeFileSync } from "node:fs";
test("emits diagnostic", (t) => {
  t.diagnostic("info message");
});
test("slow operation", { timeout: 1_150 }, async () => {
  const marker = import.meta.filename + ".attempted";
  if (existsSync(marker)) return;
  writeFileSync(marker, "");
  await new Promise((done) => setTimeout(done, 1_250));
});
`;
        const result = await inject(t, [fixture], "high", "unit");
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.match(result.stdout, /Retrying 1 files in isolation \(concurrency 1\)/u);
        assert.match(
          result.stdout,
          /SWARMREADY_INTERMITTENT_TEST fixture-0\.test\.ts::slow operation/u,
        );
        assert.equal(existsSync(result.artifact), true);
      },
    ),
    suite.test(
      "unit group runs test files directly without --test while process group uses isolated --test",
      { skip: process.platform !== "linux" },
      async (t) => {
        const probeFixture = `
import assert from "node:assert/strict";
import { test } from "node:test";
test("isolation check", () => {
  console.log("ISOLATION=" + JSON.stringify({
    execArgv: process.execArgv,
    context: process.env.NODE_TEST_CONTEXT ?? null,
  }));
  assert.ok(true);
});
`;
        const unitResult = await inject(t, [probeFixture], "high", "unit");
        assert.equal(unitResult.status, 0, unitResult.stdout + unitResult.stderr);
        const unitMatch = /^ISOLATION=(.+)$/mu.exec(unitResult.stdout);
        assert.ok(unitMatch?.[1] !== undefined, unitResult.stdout + unitResult.stderr);
        const unitInfo = JSON.parse(unitMatch[1]) as { execArgv: string[]; context: string | null };
        assert.equal(unitInfo.context, null);
        assert.equal(unitInfo.execArgv.includes("--test"), false);
        assert.equal(unitInfo.execArgv.includes("--test-isolation=process"), false);

        const processResult = await inject(t, [probeFixture], "high", "process");
        assert.equal(processResult.status, 0, processResult.stdout + processResult.stderr);
        const processMatch = /^ISOLATION=(.+)$/mu.exec(processResult.stdout);
        assert.ok(processMatch?.[1] !== undefined, processResult.stdout + processResult.stderr);
        const processInfo = JSON.parse(processMatch[1]) as {
          execArgv: string[];
          context: string | null;
        };
        assert.equal(processInfo.context, "child-v8");
        assert.equal(processInfo.execArgv.includes("--test-isolation=process"), true);
      },
    ),
  ]);
});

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

void test("failureReporter handles all Node async-activity diagnostic forms and ignores benign ones", async () => {
  const file = "/repo/sample.test.ts";
  type ReporterEvent =
    Parameters<typeof failureReporter>[0] extends AsyncIterable<infer Event> ? Event : never;
  const diagnostic = (message: string): ReporterEvent => ({
    type: "test:diagnostic",
    data: { nesting: 0, message, level: "info", file },
  });
  async function collect(messages: readonly string[]): Promise<FailureEvent[]> {
    const out: FailureEvent[] = [];
    const source = (async function* () {
      for (const message of messages) {
        await Promise.resolve();
        yield diagnostic(message);
      }
    })();
    for await (const line of failureReporter(source)) out.push(JSON.parse(line) as FailureEvent);
    return out;
  }

  const blocking = await collect([
    'Error: Test "x" generated asynchronous activity after the test ended. This activity created the error "Error: boom" and would have caused the test to fail, but instead triggered an uncaughtException event.',
    'Error: Test "" generated asynchronous activity after the test ended. This activity created the error "Error: empty" and would have caused the test to fail, but instead triggered an unhandledRejection event.',
    'Error: Test hook "before" generated asynchronous activity after the test ended. This activity created the error "Error: hook boom" and would have caused the test to fail, but instead triggered an uncaughtException event.',
    'Error: Test hook "afterEach" at sample.test.ts:4:1 generated asynchronous activity after the test ended. This activity created the error "Error: line1\nline2" and would have caused the test to fail, but instead triggered an unhandledRejection event.',
    'Error: A resource generated asynchronous activity after the test ended. This activity created the error "Error: mod" which triggered an uncaughtException event, caught by the test runner.',
    'Error: A resource generated asynchronous activity after the test ended. This activity created the error "Error: rej\ndetail" which triggered an unhandledRejection event, caught by the test runner.',
  ]);
  assert.deepEqual(
    blocking.map((event) =>
      event.kind === "failure"
        ? { kind: event.kind, name: event.name, timeout: event.timeout }
        : event,
    ),
    [
      { kind: "failure", name: "x", timeout: false },
      { kind: "failure", name: file, timeout: false },
      { kind: "failure", name: "before", timeout: false },
      { kind: "failure", name: "afterEach", timeout: false },
      { kind: "failure", name: file, timeout: false },
      { kind: "failure", name: file, timeout: false },
    ],
  );

  const benign = await collect([
    "info message",
    "tests 2",
    "pass 2",
    "Note: generated asynchronous activity",
  ]);
  assert.deepEqual(benign, []);
});
