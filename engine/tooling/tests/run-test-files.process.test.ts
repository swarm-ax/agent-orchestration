import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import { reportFocusedSummaries } from "../run-test-files.ts";
import { EXCLUSIVE_TESTS, focusedConcurrency } from "../run-tests.ts";
import { scratchRoot } from "../scratch-root.ts";

const runnerModuleUrl = pathToFileURL(join(import.meta.dirname, "../run-test-files.ts")).href;

function stillAlive(pid: number): boolean {
  const result = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  if (result.error !== undefined) throw result.error;
  return result.status === 0 && !result.stdout.trim().startsWith("Z");
}

function runIsolatedProbe(
  dir: string,
  script: string,
  extraEnv: NodeJS.ProcessEnv = {},
): { status: number | null; stdout: string; stderr: string } {
  const probePath = join(dir, "probe.ts");
  writeFileSync(probePath, script);
  const env = { ...process.env };
  Reflect.deleteProperty(env, "NODE_TEST_CONTEXT");
  Reflect.deleteProperty(env, "NODE_COMPILE_CACHE");
  Reflect.deleteProperty(env, "NODE_DISABLE_COMPILE_CACHE");
  const result = spawnSync(process.execPath, [probePath], {
    cwd: dir,
    encoding: "utf8",
    timeout: 15_000,
    env: { ...env, ...extraEnv },
  });
  assert.ifError(result.error);
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

await test("TestFiles direct mode runs a single Node process, shares NODE_COMPILE_CACHE, and reports failures", (t) => {
  const dir = mkdtempSync(join(scratchRoot(), "ao-direct-runner-"));
  const scratch = join(dir, "scratch");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  const passFile = join(dir, "pass.test.ts");
  const failFile = join(dir, "fail.test.ts");
  const record = join(dir, "observed.json");
  const summaryPath = join(dir, "summary.json");
  writeFileSync(
    passFile,
    `
import { writeFileSync } from "node:fs";
import { test } from "node:test";
test("records direct execution", () => {
  writeFileSync(${JSON.stringify(record)}, JSON.stringify({
    execArgv: process.execArgv,
    compileCache: process.env.NODE_COMPILE_CACHE ?? null,
    testContext: process.env.NODE_TEST_CONTEXT ?? null,
  }));
});
`,
  );
  writeFileSync(
    failFile,
    `
import assert from "node:assert/strict";
import { test } from "node:test";
test("deliberate failure", () => {
  assert.fail("boom");
});
`,
  );
  const probe = runIsolatedProbe(
    dir,
    `
import { writeFileSync } from "node:fs";
import { TestFiles } from ${JSON.stringify(runnerModuleUrl)};
const runner = new TestFiles({ ...process.env }, ${JSON.stringify(scratch)}, () => 30_000);
const results = await runner.run(${JSON.stringify([passFile, failFile])}, 2, false, false);
writeFileSync(${JSON.stringify(summaryPath)}, JSON.stringify(results));
`,
  );
  assert.equal(probe.status, 0, probe.stderr + probe.stdout);
  const results = JSON.parse(readFileSync(summaryPath, "utf8")) as {
    file: string;
    failed: boolean;
    failures: unknown;
  }[];
  const byFile = new Map(results.map((item) => [item.file, item]));
  assert.equal(byFile.get(passFile)?.failed, false);
  assert.equal(byFile.get(failFile)?.failed, true);
  assert.equal(byFile.get(failFile)?.failures, null);

  const observed = JSON.parse(readFileSync(record, "utf8")) as {
    execArgv: string[];
    compileCache: string | null;
    testContext: string | null;
  };
  assert.equal(observed.execArgv.includes("--test"), false);
  assert.equal(observed.compileCache, join(scratch, "node-compile-cache"));
  assert.equal(observed.testContext, null);
  assert.equal(existsSync(join(scratch, "node-compile-cache")), true);
});

await test("TestFiles preserves an explicit NODE_COMPILE_CACHE setting", (t) => {
  const dir = mkdtempSync(join(scratchRoot(), "ao-cache-override-"));
  const scratch = join(dir, "scratch");
  const custom = join(dir, "custom-cache");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  const file = join(dir, "check.test.ts");
  const record = join(dir, "cache.txt");
  const summaryPath = join(dir, "summary.json");
  writeFileSync(
    file,
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(record)}, process.env.NODE_COMPILE_CACHE ?? "");
`,
  );
  const probe = runIsolatedProbe(
    dir,
    `
import { writeFileSync } from "node:fs";
import { TestFiles } from ${JSON.stringify(runnerModuleUrl)};
const runner = new TestFiles({ ...process.env, NODE_COMPILE_CACHE: ${JSON.stringify(custom)} }, ${JSON.stringify(scratch)}, () => 30_000);
const results = await runner.run([${JSON.stringify(file)}], 1, false, false);
writeFileSync(${JSON.stringify(summaryPath)}, JSON.stringify(results));
`,
  );
  assert.equal(probe.status, 0, probe.stderr + probe.stdout);
  const results = JSON.parse(readFileSync(summaryPath, "utf8")) as { failed: boolean }[];
  assert.equal(results[0]?.failed, false);
  assert.equal(readFileSync(record, "utf8"), custom);
});

await test(
  "TestFiles direct mode terminates timed-out process groups including SIGTERM-ignoring grandchildren",
  { skip: process.platform === "win32", timeout: 15_000 },
  (t) => {
    const dir = mkdtempSync(join(scratchRoot(), "ao-direct-timeout-"));
    const scratch = join(dir, "scratch");
    const marker = join(dir, "pids.json");
    const summaryPath = join(dir, "summary.json");
    t.after(() => {
      if (existsSync(marker)) {
        const pids = JSON.parse(readFileSync(marker, "utf8")) as number[];
        for (const pid of pids) {
          if (stillAlive(pid)) process.kill(pid, "SIGKILL");
        }
      }
      rmSync(dir, { recursive: true, force: true });
    });
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    const file = join(dir, "hang.test.ts");
    writeFileSync(
      file,
      `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
test("hangs with stubborn grandchild", async () => {
  const grandchild = spawn(process.execPath, ["-e", ${JSON.stringify(`
    process.on("SIGTERM", () => {});
    console.log("ready");
    setInterval(() => {}, 1_000);
  `)}]);
  await new Promise((ready) => grandchild.stdout.once("data", ready));
  writeFileSync(${JSON.stringify(marker)}, JSON.stringify([process.pid, grandchild.pid]));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
});
`,
    );
    const probe = runIsolatedProbe(
      dir,
      `
import { writeFileSync } from "node:fs";
import { TestFiles } from ${JSON.stringify(runnerModuleUrl)};
const runner = new TestFiles({ ...process.env }, ${JSON.stringify(scratch)}, () => 600);
const results = await runner.run([${JSON.stringify(file)}], 1, false, false);
writeFileSync(${JSON.stringify(summaryPath)}, JSON.stringify({ results, exitCode: process.exitCode ?? null }));
`,
    );
    assert.equal(probe.status, 1, probe.stderr + probe.stdout);
    const summary = JSON.parse(readFileSync(summaryPath, "utf8")) as {
      results: { failed: boolean }[];
      exitCode: number | null;
    };
    assert.equal(summary.results[0]?.failed, true);
    assert.equal(summary.exitCode, 1);
    const pids = JSON.parse(readFileSync(marker, "utf8")) as number[];
    assert.equal(pids.length, 2);
    for (const pid of pids) assert.equal(stillAlive(pid), false, `pid ${pid} survived timeout`);
  },
);

void test("reportFocusedSummaries rejects a summary whose reported file does not match the requested path", (t) => {
  const dir = mkdtempSync(join(scratchRoot(), "ao-summary-path-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const previousCode = process.exitCode;
  t.after(() => {
    process.exitCode = previousCode;
  });
  process.exitCode = undefined;
  const errors: string[] = [];
  const logs: string[] = [];
  t.mock.method(console, "error", (msg: string) => errors.push(msg));
  t.mock.method(console, "log", (msg: string) => logs.push(msg));

  reportFocusedSummaries(
    ["case[1].test.ts"],
    [
      {
        file: "case[1].test.ts",
        duration: 10,
        timeoutMs: 180_000,
        failed: false,
        failures: null,
        summary: { file: join(dir, "case1.test.ts"), tests: 1, skipped: 0 },
      },
    ],
    dir,
  );
  assert.equal(process.exitCode, 1);
  assert.deepEqual(errors, ["case[1].test.ts: no tests found"]);
  assert.deepEqual(logs, ["ran 0 tests in 1 files"]);
});

void test("focused runs normalize ./, absolute, and symlinked paths for burst-128 drain serialization", (t) => {
  const runner = join(import.meta.dirname, "../run-tests.ts");
  const outer = mkdtempSync(join(scratchRoot(), "ao-runner-focused-burst-"));
  const cwd = join(outer, "work");
  t.after(() => rmSync(outer, { recursive: true, force: true }));
  const burst = "src/commands/ledger/burst-128.process.test.ts";
  mkdirSync(join(cwd, "src/commands/ledger"), { recursive: true });
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  writeFileSync(
    join(cwd, burst),
    'import assert from "node:assert/strict"; import { existsSync } from "node:fs"; import { test } from "node:test"; test("burst", () => assert.ok(existsSync("first.done") && existsSync("second.done")));\n',
  );
  for (const name of ["first", "second"]) {
    writeFileSync(
      join(cwd, name + ".process.test.ts"),
      `import { writeFileSync } from "node:fs"; import { test } from "node:test"; test(${JSON.stringify(name)}, () => writeFileSync(${JSON.stringify(name + ".done")}, ""));\n`,
    );
  }
  const linkedCwd = join(outer, "work-link");
  symlinkSync(cwd, linkedCwd);
  const linkedBurst = join(outer, "burst-link.process.test.ts");
  symlinkSync(join(cwd, burst), linkedBurst);
  for (const burstArg of ["./" + burst, join(cwd, burst), join(linkedCwd, burst), linkedBurst]) {
    rmSync(join(cwd, "first.done"), { force: true });
    rmSync(join(cwd, "second.done"), { force: true });
    const res = spawnSync(
      process.execPath,
      [runner, burstArg, "first.process.test.ts", "second.process.test.ts"],
      {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          NODE_TEST_CONTEXT: undefined,
          AO_VERIFY_SLOT: "0",
          AO_ENGINE_TEST_CONCURRENCY: "2",
        },
      },
    );
    assert.equal(res.status, 0, `${burstArg}: ${res.stderr}${res.stdout}`);
    assert.equal(res.stdout.trimEnd().split("\n").at(-1), "ran 3 tests in 3 files");
  }
});

void test("focused runs forward Node execArgv options such as --test-name-pattern and --require", (t) => {
  const runner = join(import.meta.dirname, "../run-tests.ts");
  const cwd = mkdtempSync(join(scratchRoot(), "ao-runner-focused-execargv-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  const preload = join(cwd, "req.cjs");
  writeFileSync(preload, "globalThis.__AO_FOCUSED_REQ__ = true;\n");
  writeFileSync(
    join(cwd, "sample.test.ts"),
    'import assert from "node:assert/strict"; import { test } from "node:test"; test("alpha", () => {}); test("needs-require", () => assert.equal((globalThis as { __AO_FOCUSED_REQ__?: boolean }).__AO_FOCUSED_REQ__, true));\n',
  );
  const runWith = (execArgs: readonly string[]) =>
    spawnSync(process.execPath, [...execArgs, runner, "sample.test.ts"], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_TEST_CONTEXT: undefined,
        AO_VERIFY_SLOT: "0",
        AO_ENGINE_TEST_CONCURRENCY: "1",
      },
    });

  const absent = runWith(["--test-name-pattern=absent"]);
  assert.equal(absent.status, 1, absent.stdout + absent.stderr);
  assert.match(absent.stderr, /sample\.test\.ts: no tests found/u);

  const onlyAlpha = runWith(["--test-name-pattern=alpha"]);
  assert.equal(onlyAlpha.status, 0, onlyAlpha.stderr + onlyAlpha.stdout);
  assert.equal(onlyAlpha.stdout.trimEnd().split("\n").at(-1), "ran 1 tests in 1 files");

  const withRequire = runWith(["--require", preload]);
  assert.equal(withRequire.status, 0, withRequire.stderr + withRequire.stdout);
  assert.equal(withRequire.stdout.trimEnd().split("\n").at(-1), "ran 2 tests in 1 files");

  const withReporterFlag = runWith(["--test-reporter=dot", "--test-name-pattern=alpha"]);
  assert.equal(withReporterFlag.status, 0, withReporterFlag.stderr + withReporterFlag.stdout);
  assert.equal(withReporterFlag.stdout.trimEnd().split("\n").at(-1), "ran 1 tests in 1 files");

  for (const underscoreFlags of [
    ["--test_reporter=dot", "--test-name-pattern=alpha"],
    [
      "--test_reporter",
      "dot",
      "--test_reporter_destination",
      "stdout",
      "--test-name-pattern=alpha",
    ],
  ]) {
    const res = runWith(underscoreFlags);
    assert.equal(res.status, 0, `${underscoreFlags.join(" ")}: ${res.stderr}${res.stdout}`);
    assert.equal(res.stdout.trimEnd().split("\n").at(-1), "ran 1 tests in 1 files");
  }
});

void test("TestFiles drains serialFile after parallel files when run from an engine subdirectory", (t) => {
  const dir = mkdtempSync(join(scratchRoot(), "ao-subdir-serial-"));
  const scratch = join(dir, "scratch");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  const otherFile = join(dir, "other.test.ts");
  const summaryPath = join(dir, "summary.json");
  const toolingDir = join(import.meta.dirname, "..");
  writeFileSync(
    otherFile,
    'import { spawnSync } from "node:child_process"; import { test } from "node:test"; test("other", () => { spawnSync(process.execPath, ["-e", ""]); });\n',
  );
  const probe = runIsolatedProbe(
    dir,
    `
import { writeFileSync } from "node:fs";
import { TestFiles } from ${JSON.stringify(runnerModuleUrl)};
process.chdir(${JSON.stringify(toolingDir)});
const runner = new TestFiles({ ...process.env }, ${JSON.stringify(scratch)}, () => 30_000);
const results = await runner.run(
  ["socket-temp.test.ts", ${JSON.stringify(otherFile)}],
  2,
  false,
  false,
  "tooling/socket-temp.test.ts",
  true,
);
writeFileSync(${JSON.stringify(summaryPath)}, JSON.stringify(results));
`,
  );
  assert.equal(probe.status, 0, probe.stderr + probe.stdout);
  const results = JSON.parse(readFileSync(summaryPath, "utf8")) as {
    file: string;
    failed: boolean;
  }[];
  assert.deepEqual(
    results.map((item) => [item.file, item.failed]),
    [
      [otherFile, false],
      ["socket-temp.test.ts", false],
    ],
  );
});

void test("focusedConcurrency classifies symlinked process and exclusive tests by normalized target path", (t) => {
  const dir = mkdtempSync(join(scratchRoot(), "ao-focused-concurrency-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  const engineRoot = join(import.meta.dirname, "../..");
  const aliasProcess = join(dir, "alias.test.ts");
  symlinkSync(join(engineRoot, "src", "cli" + ".process.test.ts"), aliasProcess);
  const [exclusiveTarget] = EXCLUSIVE_TESTS;
  assert.ok(exclusiveTarget !== undefined);
  const aliasExclusive = join(dir, "alias-exclusive.test.ts");
  symlinkSync(join(engineRoot, exclusiveTarget), aliasExclusive);
  const unitFile = join(dir, "unit.test.ts");
  writeFileSync(unitFile, 'import { test } from "node:test"; test("ok", () => {});\n');

  assert.equal(focusedConcurrency([aliasExclusive], dir, "1", ""), 1);
  assert.ok(focusedConcurrency([aliasProcess], dir, "1", "") <= 4);

  const runTestsModuleUrl = pathToFileURL(join(import.meta.dirname, "../run-tests.ts")).href;
  const preload = `
import fs from "node:fs";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
const read = fs.readFileSync;
fs.readFileSync = (path, ...options) =>
  typeof path === "string" && path.endsWith("/cpu.max") ? "max 100000" : read(path, ...options);
os.availableParallelism = () => 20;
syncBuiltinESMExports();
`;
  const probePath = join(dir, "probe-concurrency.ts");
  writeFileSync(
    probePath,
    `
import { focusedConcurrency } from ${JSON.stringify(runTestsModuleUrl)};
console.log(JSON.stringify({
  processAlias: focusedConcurrency([${JSON.stringify(aliasProcess)}], ${JSON.stringify(dir)}),
  exclusiveAlias: focusedConcurrency([${JSON.stringify(aliasExclusive)}], ${JSON.stringify(dir)}),
  unitFile: focusedConcurrency([${JSON.stringify(unitFile)}], ${JSON.stringify(dir)}),
}));
`,
  );
  const res = spawnSync(
    process.execPath,
    ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, probePath],
    {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        CI: "1",
        AO_ENGINE_TEST_CONCURRENCY: "",
        NODE_TEST_CONTEXT: undefined,
      },
    },
  );
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.deepEqual(JSON.parse(res.stdout.trim()), {
    processAlias: 4,
    exclusiveAlias: 1,
    unitFile: 20,
  });
});
