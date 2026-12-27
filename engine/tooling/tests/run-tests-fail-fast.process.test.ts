import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { scratchRoot } from "../scratch-root.ts";

const engineRoot = resolve(import.meta.dirname, "../..");
const runTestsPath = resolve(engineRoot, "tooling/run-tests.ts");

const quietCgroup = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const read = fs.readFileSync;
fs.readFileSync = (path, ...rest) => {
  if (String(path).endsWith("memory.max")) throw new Error("hidden");
  return read(path, ...rest);
};
syncBuiltinESMExports();`;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

void test("--fail-fast with 2 workers aborts a 25s sleeping file right after a sibling fails", (t) => {
  const root = mkdtempSync(join(scratchRoot(), "ao-r1-ff-"));
  const suite = join(root, "suite");
  const slotDir = join(root, "slots");
  const scratchDir = join(root, "scratch");
  const pidFile = join(root, "sleeper.pid");
  for (const dir of [suite, slotDir, scratchDir]) mkdirSync(dir, { recursive: true });
  t.after(() => {
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0 && isAlive(pid)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
    }
    rmSync(root, { recursive: true, force: true });
  });

  writeFileSync(join(suite, "package.json"), '{"type":"module"}');
  writeFileSync(
    join(suite, "a.test.ts"),
    `import { writeFileSync } from "node:fs";
import { test } from "node:test";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
test("sleeps-25s", async () => {
  await new Promise((done) => setTimeout(done, 25_000));
});\n`,
  );
  writeFileSync(
    join(suite, "b.test.ts"),
    `import assert from "node:assert/strict";
import { test } from "node:test";
test("fails-5ms", async () => {
  await new Promise((done) => setTimeout(done, 5));
  assert.fail("boom");
});\n`,
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AO_ENGINE_TEST_CONCURRENCY: "2",
    AO_VERIFY_SLOT_DIR: slotDir,
    AO_VERIFY_SLOTS: "1",
    AO_TEST_TMPDIR: scratchDir,
    TMPDIR: scratchDir,
  };
  for (const key of [
    "CI",
    "AO_VERIFY_SLOT",
    "AO_VERIFY_SLOT_HELD",
    "AO_SCRATCH_MANAGED_DIR",
    "NODE_TEST_CONTEXT",
  ])
    Reflect.deleteProperty(env, key);

  const started = Date.now();
  const res = spawnSync(
    process.execPath,
    [
      "--import",
      `data:text/javascript,${encodeURIComponent(quietCgroup)}`,
      runTestsPath,
      "--",
      "a.test.ts",
      "b.test.ts",
      "--fail-fast",
    ],
    { cwd: suite, env, encoding: "utf8", timeout: 5_000 },
  );
  const elapsed = Date.now() - started;
  assert.equal(res.error, undefined, `timed out after ${elapsed}ms: ${res.stderr}\n${res.stdout}`);
  assert.equal(res.signal, null, `killed by ${res.signal}: ${res.stderr}`);
  assert.equal(res.status, 1, res.stderr + res.stdout);
  assert.ok(elapsed < 4_000, `expected fast abort, took ${elapsed}ms\n${res.stdout}`);
  assert.match(res.stdout, /boom/u);
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    assert.equal(isAlive(pid), false, `sleeping worker pid ${pid} survived --fail-fast`);
  }
});
