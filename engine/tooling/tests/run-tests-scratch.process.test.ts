import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { signalGroup } from "../../src/lifecycle-supervisor.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";
import { SCRATCH_ENV_VARS, tryLock } from "../scratch-dir.ts";
import { scratchRoot } from "../scratch-root.ts";

const runner = resolve(import.meta.dirname, "../run-tests.ts");
const userFolder = `ao-scratch-${String(process.getuid?.())}`;
const limit = { timeout: PROCESS_HANG_TIMEOUT_MS };

function cleanEnv(root: string, slotDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AO_TEST_TMPDIR: root,
    AO_VERIFY_SLOT_DIR: slotDir,
    AO_VERIFY_SLOTS: "1",
    AO_ENGINE_TEST_CONCURRENCY: "1",
    NODE_TEST_CONTEXT: undefined,
    TMPDIR: "/outer/tmpdir",
    TMP: "/outer/tmp",
    TEMP: "/outer/temp",
  };
  for (const key of [
    "CI",
    "AO_VERIFY_SLOT",
    "AO_VERIFY_SLOT_HELD",
    "AO_NATIVE_BUILD_SLOT_HELD",
    "AO_REPLAY_SLOT_HELD",
    "AO_SCRATCH_MANAGED_DIR",
  ]) {
    Reflect.deleteProperty(env, key);
  }
  return { ...env, ...extra };
}

function makeSuite(t: TestContext, testSource: string) {
  const outer = mkdtempSync(join(scratchRoot(), "ao-run-tests-scratch-"));
  const cwd = join(outer, "work");
  const root = join(outer, "scratch");
  const slotDir = join(outer, "slots");
  for (const dir of [cwd, root, slotDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(cwd, "package.json"), '{"type":"module"}');
  writeFileSync(join(cwd, "sample.test.ts"), testSource);
  t.after(() => rmSync(outer, { recursive: true, force: true }));
  return { outer, cwd, root, slotDir };
}

const exitEnvPreload = `
const keys = ["TMPDIR", "TMP", "TEMP", "AO_TEST_TMPDIR", "AO_SCRATCH_MANAGED_DIR"];
if (process.argv[1] === ${JSON.stringify(runner)}) {
  process.on("exit", () => {
    process.stderr.write("EXIT_ENV=" + JSON.stringify(Object.fromEntries(keys.map((k) => [k, process.env[k] ?? null]))) + "\\n");
  });
}
`;

function parseExitEnv(stderr: string): Record<string, string | null> {
  const match = /^EXIT_ENV=(.+)$/mu.exec(stderr);
  assert.ok(match !== null, stderr);
  return JSON.parse(match[1] ?? "{}") as Record<string, string | null>;
}

const preloadFlag = `--import=data:text/javascript,${encodeURIComponent(exitEnvPreload)}`;

await test(
  "run-tests exports the managed folder to children and restores env on success and error",
  limit,
  (t) => {
    for (const [outcome, shouldFail] of [
      ["success", false],
      ["failure", true],
    ] as const) {
      const reportPath = join(scratchRoot(), `rt-env-${process.pid}-${outcome}.json`);
      t.after(() => rmSync(reportPath, { force: true }));
      const suite = makeSuite(
        t,
        `
      import { writeFileSync } from "node:fs";
      import { test } from "node:test";
      test("report", () => {
        writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({
          TMPDIR: process.env.TMPDIR,
          TMP: process.env.TMP,
          TEMP: process.env.TEMP,
          AO_TEST_TMPDIR: process.env.AO_TEST_TMPDIR,
          AO_SCRATCH_MANAGED_DIR: process.env.AO_SCRATCH_MANAGED_DIR,
          AO_VERIFY_SLOT_HELD: process.env.AO_VERIFY_SLOT_HELD,
        }));
        ${shouldFail ? 'throw new Error("boom");' : ""}
      });
      `,
      );
      const env = cleanEnv(suite.root, suite.slotDir);
      const res = spawnSync(process.execPath, [preloadFlag, runner, "--group", "unit"], {
        cwd: suite.cwd,
        env,
        encoding: "utf8",
      });
      assert.equal(res.status, shouldFail ? 1 : 0, res.stderr);
      const reported = JSON.parse(readFileSync(reportPath, "utf8")) as Record<string, string>;
      const scratch = reported["TMPDIR"] ?? "";
      assert.equal(dirname(scratch), join(suite.root, userFolder));
      for (const key of SCRATCH_ENV_VARS) assert.equal(reported[key], scratch);
      assert.equal(reported["AO_VERIFY_SLOT_HELD"], "1");
      assert.equal(existsSync(scratch), false);
      assert.deepEqual(parseExitEnv(res.stderr), {
        TMPDIR: "/outer/tmpdir",
        TMP: "/outer/tmp",
        TEMP: "/outer/temp",
        AO_TEST_TMPDIR: suite.root,
        AO_SCRATCH_MANAGED_DIR: null,
      });
    }
  },
);

await test(
  "run-tests restores env after SIGTERM and removes scratch after SIGKILL",
  limit,
  async (t) => {
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      const markerFile = join(scratchRoot(), `rt-sig-${process.pid}-${signal}`);
      t.after(() => rmSync(markerFile, { force: true }));
      const suite = makeSuite(
        t,
        `
      import { writeFileSync } from "node:fs";
      import { test } from "node:test";
      test("hang", async () => {
        writeFileSync(${JSON.stringify(markerFile)}, process.env.TMPDIR ?? "");
        await new Promise(() => undefined);
      });
      `,
      );
      const env = cleanEnv(suite.root, suite.slotDir);
      const child = spawn(process.execPath, [preloadFlag, runner, "--group", "unit"], {
        cwd: suite.cwd,
        detached: true,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      t.after(() => child.kill("SIGKILL"));
      let stderr = "";
      child.stderr.on("data", (b: Buffer) => {
        stderr += b.toString();
      });
      while (!existsSync(markerFile) || readFileSync(markerFile, "utf8") === "") await delay(20);
      const scratch = readFileSync(markerFile, "utf8");
      assert.equal(dirname(scratch), join(suite.root, userFolder));
      if (signal === "SIGTERM") {
        child.kill("SIGTERM");
      } else {
        assert.equal(signalGroup(Number(child.pid), "SIGKILL"), true);
      }
      const [code] = (await once(child, "exit")) as [number | null];
      while (existsSync(scratch)) await delay(20);
      assert.deepEqual(
        readdirSync(join(suite.root, userFolder)).filter((n) => !n.startsWith(".prune.lock")),
        [],
      );
      if (signal === "SIGTERM") {
        assert.equal(code, 143, stderr);
        assert.deepEqual(parseExitEnv(stderr), {
          TMPDIR: "/outer/tmpdir",
          TMP: "/outer/tmp",
          TEMP: "/outer/temp",
          AO_TEST_TMPDIR: suite.root,
          AO_SCRATCH_MANAGED_DIR: null,
        });
      }
    }
  },
);

await test(
  "run-tests waits for a verify slot before opening scratch or catching SIGTERM, while --lint, CI, and AO_VERIFY_SLOT=0 bypass slots",
  limit,
  async (t) => {
    const suite = makeSuite(t, 'import { test } from "node:test"; test("ok", () => {});');
    const lock = tryLock(join(suite.slotDir, "slot-0.lock.sqlite"));
    assert.ok(lock !== undefined);
    let lockOpen = true;
    const releaseLock = () => {
      if (!lockOpen) return;
      lockOpen = false;
      lock.close();
    };
    t.after(releaseLock);

    const binDir = join(suite.outer, "bin");
    mkdirSync(binDir);
    writeFileSync(join(binDir, "oxlint"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const lintRes = spawnSync(process.execPath, [runner, "--lint"], {
      cwd: suite.cwd,
      env: cleanEnv(suite.root, suite.slotDir, { PATH: `${binDir}:${process.env.PATH ?? ""}` }),
      encoding: "utf8",
    });
    assert.equal(lintRes.status, 0, lintRes.stderr);
    assert.equal(existsSync(join(suite.root, userFolder)), false);

    for (const bypass of [{ CI: "true" }, { AO_VERIFY_SLOT: "0" }]) {
      const res = spawnSync(process.execPath, [runner, "--group", "unit"], {
        cwd: suite.cwd,
        env: cleanEnv(suite.root, suite.slotDir, bypass),
        encoding: "utf8",
      });
      assert.equal(res.status, 0, res.stderr);
    }

    const blockedRoot = join(suite.outer, "blocked-scratch");
    mkdirSync(blockedRoot);
    const waiting = spawn(process.execPath, [runner, "--group", "unit"], {
      cwd: suite.cwd,
      env: cleanEnv(blockedRoot, suite.slotDir),
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => waiting.kill("SIGKILL"));
    await delay(150);
    assert.equal(waiting.exitCode, null);
    assert.equal(existsSync(join(blockedRoot, userFolder)), false);
    waiting.kill("SIGTERM");
    const [code, sig] = (await once(waiting, "exit")) as [number | null, NodeJS.Signals | null];
    assert.equal(sig, "SIGTERM");
    assert.equal(code, null);
    assert.equal(existsSync(join(blockedRoot, userFolder)), false);
    releaseLock();
  },
);

await test(
  "focused file runs hold a verify slot, use the managed scratch folder, and restore env",
  limit,
  async (t) => {
    const reportPath = join(scratchRoot(), `rt-focused-env-${process.pid}.json`);
    t.after(() => rmSync(reportPath, { force: true }));
    const suite = makeSuite(
      t,
      `
      import { writeFileSync } from "node:fs";
      import { test } from "node:test";
      test("focused scratch env", () => {
        writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({
          TMPDIR: process.env.TMPDIR,
          TMP: process.env.TMP,
          TEMP: process.env.TEMP,
          AO_TEST_TMPDIR: process.env.AO_TEST_TMPDIR,
          AO_SCRATCH_MANAGED_DIR: process.env.AO_SCRATCH_MANAGED_DIR,
          AO_VERIFY_SLOT_HELD: process.env.AO_VERIFY_SLOT_HELD,
        }));
      });
      `,
    );
    const res = spawnSync(process.execPath, [preloadFlag, runner, "sample.test.ts"], {
      cwd: suite.cwd,
      env: cleanEnv(suite.root, suite.slotDir),
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.equal(res.stdout.trimEnd().split("\n").at(-1), "ran 1 tests in 1 files");
    const reported = JSON.parse(readFileSync(reportPath, "utf8")) as Record<string, string>;
    const scratch = reported["TMPDIR"] ?? "";
    assert.equal(dirname(scratch), join(suite.root, userFolder));
    for (const key of SCRATCH_ENV_VARS) assert.equal(reported[key], scratch);
    assert.equal(reported["AO_VERIFY_SLOT_HELD"], "1");
    assert.equal(existsSync(scratch), false);
    assert.deepEqual(parseExitEnv(res.stderr), {
      TMPDIR: "/outer/tmpdir",
      TMP: "/outer/tmp",
      TEMP: "/outer/temp",
      AO_TEST_TMPDIR: suite.root,
      AO_SCRATCH_MANAGED_DIR: null,
    });

    const lock = tryLock(join(suite.slotDir, "slot-0.lock.sqlite"));
    assert.ok(lock !== undefined);
    let lockOpen = true;
    const releaseLock = () => {
      if (!lockOpen) return;
      lockOpen = false;
      lock.close();
    };
    t.after(releaseLock);
    const blockedRoot = join(suite.outer, "focused-blocked-scratch");
    mkdirSync(blockedRoot);
    const waiting = spawn(process.execPath, [runner, "sample.test.ts"], {
      cwd: suite.cwd,
      env: cleanEnv(blockedRoot, suite.slotDir),
      stdio: ["ignore", "pipe", "pipe"],
    });
    t.after(() => waiting.kill("SIGKILL"));
    await delay(150);
    assert.equal(waiting.exitCode, null);
    assert.equal(existsSync(join(blockedRoot, userFolder)), false);
    waiting.kill("SIGTERM");
    const [code, sig] = (await once(waiting, "exit")) as [number | null, NodeJS.Signals | null];
    assert.equal(sig, "SIGTERM");
    assert.equal(code, null);
    assert.equal(existsSync(join(blockedRoot, userFolder)), false);
    releaseLock();
  },
);
