import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { TestFiles } from "../run-test-files.ts";
import { scratchRoot } from "../scratch-root.ts";

function stillAlive(pid: number): boolean {
  const result = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
  if (result.error !== undefined) throw result.error;
  return result.status === 0 && !result.stdout.trim().startsWith("Z");
}

await test("TestFiles direct mode runs a single Node process, shares NODE_COMPILE_CACHE, and reports failures", async (t) => {
  const dir = mkdtempSync(join(scratchRoot(), "ao-direct-runner-"));
  const scratch = join(dir, "scratch");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  const passFile = join(dir, "pass.test.ts");
  const failFile = join(dir, "fail.test.ts");
  const record = join(dir, "observed.json");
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
  const env = { ...process.env };
  Reflect.deleteProperty(env, "NODE_COMPILE_CACHE");
  Reflect.deleteProperty(env, "NODE_TEST_CONTEXT");
  const runner = new TestFiles(env, scratch, () => 30_000);
  const results = await runner.run([passFile, failFile], 2, false, false);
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

await test("TestFiles preserves an explicit NODE_COMPILE_CACHE setting", async (t) => {
  const dir = mkdtempSync(join(scratchRoot(), "ao-cache-override-"));
  const scratch = join(dir, "scratch");
  const custom = join(dir, "custom-cache");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "package.json"), '{"type":"module"}');
  const file = join(dir, "check.test.ts");
  const record = join(dir, "cache.txt");
  writeFileSync(
    file,
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(record)}, process.env.NODE_COMPILE_CACHE ?? "");
`,
  );
  const runner = new TestFiles(
    { ...process.env, NODE_COMPILE_CACHE: custom },
    scratch,
    () => 30_000,
  );
  const results = await runner.run([file], 1, false, false);
  assert.equal(results[0]?.failed, false);
  assert.equal(readFileSync(record, "utf8"), custom);
});

await test(
  "TestFiles direct mode terminates timed-out process groups including SIGTERM-ignoring grandchildren",
  { skip: process.platform === "win32", timeout: 15_000 },
  async (t) => {
    const dir = mkdtempSync(join(scratchRoot(), "ao-direct-timeout-"));
    const scratch = join(dir, "scratch");
    const marker = join(dir, "pids.json");
    const savedExitCode = process.exitCode;
    t.after(() => {
      process.exitCode = savedExitCode;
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
    const runner = new TestFiles({ ...process.env }, scratch, () => 600);
    const results = await runner.run([file], 1, false, false);
    assert.equal(results[0]?.failed, true);
    assert.equal(process.exitCode, 1);
    const pids = JSON.parse(readFileSync(marker, "utf8")) as number[];
    assert.equal(pids.length, 2);
    for (const pid of pids) assert.equal(stillAlive(pid), false, `pid ${pid} survived timeout`);
  },
);
