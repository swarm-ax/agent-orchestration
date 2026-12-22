import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { withPlanLock } from "./lock.ts";

const lockModule = new URL("./lock.ts", import.meta.url).href;

function workspace(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "orch-plan-lock-hardening-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeStub(dir: string, body: string): string {
  mkdirSync(dir, { recursive: true });
  const stub = join(dir, "python3");
  writeFileSync(stub, `#!/bin/sh\n${body}\n`);
  chmodSync(stub, 0o755);
  return stub;
}

function expectErrno(fn: () => void, codes: readonly string[]): void {
  assert.throws(fn, (error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code;
    return typeof code === "string" && codes.includes(code);
  });
}

void test("rejects a symlink to a regular file without running the operation", (t) => {
  const root = workspace(t);
  const plan = join(root, "plan.md");
  const target = join(root, "target.txt");
  writeFileSync(target, "untouched");
  symlinkSync(target, `${plan}.items.lock`);
  let ran = false;
  expectErrno(
    () =>
      withPlanLock(plan, () => {
        ran = true;
      }),
    ["ELOOP"],
  );
  assert.equal(ran, false);
  assert.equal(readFileSync(target, "utf8"), "untouched");
});

void test("rejects a broken symlink without creating its target", (t) => {
  const root = workspace(t);
  const plan = join(root, "plan.md");
  const missing = join(root, "missing.lock");
  symlinkSync(missing, `${plan}.items.lock`);
  let ran = false;
  expectErrno(
    () =>
      withPlanLock(plan, () => {
        ran = true;
      }),
    ["ELOOP"],
  );
  assert.equal(ran, false);
  assert.equal(existsSync(missing), false);
});

void test("rejects a symlink to a FIFO without blocking", (t) => {
  const root = workspace(t);
  const plan = join(root, "plan.md");
  const fifo = join(root, "named.pipe");
  execFileSync("mkfifo", [fifo]);
  symlinkSync(fifo, `${plan}.items.lock`);
  const code = `
    import { withPlanLock } from ${JSON.stringify(lockModule)};
    try {
      withPlanLock(process.argv[1], () => { process.exitCode = 2; });
      process.exitCode = 3;
    } catch (error) {
      process.stderr.write(String(error.code ?? error.message));
      process.exitCode = error.code === "ELOOP" ? 0 : 1;
    }
  `;
  const run = spawnSync(process.execPath, ["--input-type=module", "--eval", code, plan], {
    encoding: "utf8",
    timeout: 2000,
  });
  assert.equal(run.signal, null, "opening symlink to FIFO must not block");
  assert.equal(run.status, 0, `expected ELOOP, got status=${run.status} stderr=${run.stderr}`);
});

void test("rejects a direct FIFO without blocking", (t) => {
  const root = workspace(t);
  const plan = join(root, "plan.md");
  execFileSync("mkfifo", [`${plan}.items.lock`]);
  const code = `
    import { withPlanLock } from ${JSON.stringify(lockModule)};
    try {
      withPlanLock(process.argv[1], () => { process.exitCode = 2; });
      process.exitCode = 3;
    } catch (error) {
      process.exitCode = /replace it with a regular file|not a regular file|ENXIO|FIFO/i.test(String(error.code ?? "") + " " + String(error.message)) ? 0 : 1;
    }
  `;
  const run = spawnSync(process.execPath, ["--input-type=module", "--eval", code, plan], {
    encoding: "utf8",
    timeout: 2000,
  });
  assert.equal(run.signal, null, "opening a direct FIFO must not block");
  assert.equal(
    run.status,
    0,
    `expected FIFO rejection, got status=${run.status} stderr=${run.stderr}`,
  );
});

void test("creates the lockfile with 0o666 masked by umask", (t) => {
  const root = workspace(t);
  const plan = join(root, "plan.md");
  const code = `
    import { withPlanLock } from ${JSON.stringify(lockModule)};
    process.umask(0o022);
    withPlanLock(process.argv[1], () => {});
  `;
  const run = spawnSync(process.execPath, ["--input-type=module", "--eval", code, plan], {
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(statSync(`${plan}.items.lock`).mode & 0o777, 0o644);
});

void test("refuses missing, empty, nonexistent, and relative PATH without creating the lockfile or running cwd stubs", (t) => {
  const root = workspace(t);
  const cwd = join(root, "cwd");
  const marker = join(root, "stub-ran");
  makeStub(cwd, `echo ran >> "${marker}"`);
  makeStub(join(cwd, "relbin"), `echo ran >> "${marker}"`);
  const pathCases: (string | undefined)[] = ["/nonexistent", "", undefined, ".", "./relbin"];
  for (const [index, pathValue] of pathCases.entries()) {
    const plan = join(root, `plan-${index}.md`);
    const envJson = JSON.stringify(pathValue === undefined ? {} : { PATH: pathValue });
    const code = `
      import { withPlanLock } from ${JSON.stringify(lockModule)};
      withPlanLock(process.argv[1], () => { throw new Error("should not run"); }, JSON.parse(process.argv[2]));
    `;
    const run = spawnSync(
      process.execPath,
      ["--input-type=module", "--eval", code, plan, envJson],
      { cwd, env: { PATH: process.env.PATH ?? "" }, encoding: "utf8" },
    );
    assert.notEqual(run.status, 0, `expected failure for PATH=${String(pathValue)}`);
    assert.equal(
      existsSync(`${plan}.items.lock`),
      false,
      `lockfile must not be created for PATH=${String(pathValue)}`,
    );
  }
  assert.equal(existsSync(marker), false, "relative/cwd python3 stub must never run");
});

void test("passes only absolute PATH entries to the lock helper and strips secret env vars", (t) => {
  const root = workspace(t);
  const stubDir = join(root, "absbin");
  const dump = join(root, "helper-env.txt");
  makeStub(stubDir, `/usr/bin/env > "${dump}"`);
  const plan = join(root, "plan.md");
  const env: NodeJS.ProcessEnv = {
    PATH: `./rel:${stubDir}:relative/dir`,
    SECRET_TOKEN: "top-secret-value",
    API_KEY: "should-not-leak",
    PWD: "/secret-pwd",
  };
  let ran = false;
  withPlanLock(
    plan,
    () => {
      ran = true;
    },
    env,
  );
  assert.equal(ran, true);
  const raw = readFileSync(dump, "utf8");
  assert.equal(raw.includes("top-secret-value"), false);
  assert.equal(raw.includes("should-not-leak"), false);
  assert.equal(raw.includes("/secret-pwd"), false);
  const lines = raw
    .trim()
    .split("\n")
    .filter((line) => line.length > 0 && !line.startsWith("_=") && !line.startsWith("PWD="));
  assert.deepEqual(lines, [`PATH=${stubDir}`]);
});
