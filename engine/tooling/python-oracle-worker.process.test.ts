import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import {
  closeOrchPythonWorker,
  orchPythonWorkerPid,
  runOrchPython,
  type OrchOptions,
} from "./python-oracle-worker.ts";

const orch = join(import.meta.dirname, "../../skills/agent-orchestration/scripts/orch.py");
const base = mkdtempSync(join(tmpdir(), "oracle-worker-"));
after(() => {
  closeOrchPythonWorker();
  rmSync(base, { recursive: true, force: true });
});

function box(name: string, assets = "version: 1\nproviders:\n  - id: claude\n    status: ok\n") {
  const home = join(base, name);
  mkdirSync(join(home, "plans"), { recursive: true });
  writeFileSync(join(home, "a.yaml"), assets);
  writeFileSync(join(home, "broken.yaml"), BROKEN);
  writeFileSync(join(home, "snapshot.json"), JSON.stringify({ threads: [], listing: {} }));
  const env = { HOME: home, PATH: process.env.PATH, _AO_HANDED_OFF: "1", AO_NO_DAEMON: "1" };
  return { cwd: home, env };
}

function cold(argv: string[], options: Omit<OrchOptions, "timeoutMs">) {
  const { status, signal, stdout, stderr } = spawnSync("python3", ["-I", orch, ...argv], {
    cwd: options.cwd,
    env: options.env,
    input: options.input,
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status, signal, stdout, stderr };
}

function same(argv: string[], options: Omit<OrchOptions, "timeoutMs">, warm = true) {
  const expected = cold(argv, options);
  const got = runOrchPython(argv, { ...options, timeoutMs: 60_000 });
  const { status, signal, stdout, stderr } = got;
  assert.deepEqual({ status, signal, stdout, stderr }, expected, argv.join(" "));
  assert.equal(got.warm, warm, argv.join(" "));
  return got;
}

const check = ["check", "--assets", "a.yaml"];
const BROKEN = "providers:\n  - id: claude\n    status: bogus\n";
const broken = ["check", "--assets", "broken.yaml"];

await test("check, select, tick and errors answer as a cold interpreter does", () => {
  const at = box("commands");
  const tick = ["tick", "--plans-dir", "plans", "--snapshot", "snapshot.json", "--assets"];
  const role = ["--role", "implementer", "--complexity", "standard", "--risk", "low"];
  same(check, at);
  same([...check, "--full"], at);
  same(["select", ...role, "--assets", "a.yaml"], at);
  same([...tick, "a.yaml", "--now", "2026-03-01T10:00:00+00:00"], at);
  assert.equal(same(["no-such-command"], at).status, 2);
  assert.equal(same(["select", "--bogus"], at).status, 2);
  same(["--help"], at);
  assert.equal(same(broken, at).status, 1);
  same(check, at);
});

await test("each call sees its own cwd, HOME, TZ and variables", () => {
  const one = box("one");
  const two = box("two", BROKEN);
  const first = same(check, one);
  const second = same(check, two);
  assert.notDeepEqual([first.status, first.stdout], [second.status, second.stdout]);
  assert.equal(same(check, one).stdout, first.stdout);
  const own = ["check"];
  for (const at of [one, two]) {
    mkdirSync(join(at.cwd, ".config/agent-orchestration"), { recursive: true });
    writeFileSync(join(at.cwd, ".config/agent-orchestration/assets.yaml"), at === one ? "" : "x\n");
    same(own, { cwd: one.cwd, env: at.env });
  }
  const role = ["--role", "implementer", "--complexity", "standard", "--risk", "low"];
  for (const TZ of ["UTC", "Etc/GMT+7"])
    same(["select", ...role, "--assets", "a.yaml"], { cwd: one.cwd, env: { ...one.env, TZ } });
  same(check, { cwd: one.cwd, env: { ...one.env, LANG: "C.UTF-8", AO_NATIVE: "0" } });
  same(check, { cwd: one.cwd, env: { ...one.env, LANG: "C" } });
  same(check, { cwd: one.cwd, env: { HOME: one.env.HOME, PATH: one.env.PATH, AO_NATIVE: "0" } });
});

await test("the non-isolated form answers as `python3 orch.py`", () => {
  const at = box("shared");
  const done = spawnSync("python3", [orch, ...check], { ...at, encoding: "utf8" });
  const got = runOrchPython(check, { ...at, timeoutMs: 60_000, isolated: false, input: "" });
  assert.deepEqual(
    [got.status, got.stdout, got.stderr, got.warm],
    [done.status, done.stdout, done.stderr, true],
  );
});

await test("kill switches, stdin, daemon-like arguments and `cold` stay cold", () => {
  const at = box("cold");
  for (const name of ["AO_ORACLE_COLD", "TEST_ORACLE_COLD"])
    same(check, { cwd: at.cwd, env: { ...at.env, [name]: "1" } }, false);
  same(["check", "--assets", "-"], { ...at, input: "version: 1\n" }, false);
  for (const extra of ["--foreground", "daemon", "hook", "operator-turn", "--idempotency-key=k"])
    same([...check, extra], at, false);
  for (const name of ["ORCH_BIN", "AO_PYTHON_CLI"])
    same(check, { cwd: at.cwd, env: { ...at.env, [name]: orch } }, false);
  assert.equal(runOrchPython(check, { ...at, timeoutMs: 60_000, cold: true }).warm, false);
  const missing = { cwd: join(base, "gone"), env: at.env, timeoutMs: 60_000 };
  assert.equal(runOrchPython(check, missing).warm, false);
});

async function gone(pid: number): Promise<boolean> {
  for (let tries = 0; tries < 200 && existsSync(`/proc/${pid}`); tries++) await sleep(25);
  return !existsSync(`/proc/${pid}`);
}

await test("a failure keeps no state, a timeout recycles and close leaves no process", async () => {
  const at = box("recycle");
  assert.equal(same(broken, at).status, 1);
  const pid = orchPythonWorkerPid();
  assert.ok(pid !== undefined);
  same(check, at);
  assert.equal(orchPythonWorkerPid(), pid);
  const late = runOrchPython(check, { ...at, timeoutMs: 1 });
  assert.equal(late.status, null);
  assert.equal(late.signal, "SIGTERM");
  assert.equal((late.error as NodeJS.ErrnoException).code, "ETIMEDOUT");
  assert.equal(orchPythonWorkerPid(), undefined);
  assert.ok(await gone(pid), "the recycled worker survived");
  same(check, at);
  const next = orchPythonWorkerPid();
  assert.ok(next !== undefined && next !== pid);
  process.kill(next, "SIGKILL");
  assert.ok(await gone(next));
  await sleep(100);
  same(check, at);
  const last = orchPythonWorkerPid();
  assert.ok(last !== undefined && last !== next);
  closeOrchPythonWorker();
  assert.ok(await gone(last), "the closed worker survived");
});

await test("a test process that just ends leaves no worker behind", async () => {
  const at = box("exit");
  const module = join(import.meta.dirname, "python-oracle-worker.ts");
  const script = `
    const worker = await import(${JSON.stringify(module)});
    worker.runOrchPython(["check"], { cwd: ".", env: process.env, timeoutMs: 60000 });
    console.log(worker.orchPythonWorkerPid());`;
  const done = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: at.cwd,
    env: { ...at.env },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(done.status, 0, done.stderr);
  assert.ok(Number(done.stdout) > 0, done.stdout);
  assert.ok(await gone(Number(done.stdout)));
});
