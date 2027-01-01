import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { PROCESS_HANG_TIMEOUT_MS } from "./process-timeout.fixture.ts";
import {
  closeOrchPythonWorker,
  orchPythonWorkerPid,
  runOrchPython,
  type OrchOptions,
} from "./python-oracle-worker.ts";

const orch = join(import.meta.dirname, "../../skills/agent-orchestration/scripts/orch.py");
const worker = join(import.meta.dirname, "python-oracle-worker.ts");
const base = mkdtempSync(join(tmpdir(), "oracle-worker-"));
const warmHost =
  process.platform === "linux" &&
  process.env.TEST_ORACLE_COLD !== "1" &&
  process.env.AO_ORACLE_COLD !== "1";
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
  const file = options.script ?? orch;
  const { status, signal, stdout, stderr } = spawnSync("python3", ["-I", file, ...argv], {
    cwd: options.cwd,
    env: options.env,
    input: options.input,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  return { status, signal, stdout, stderr };
}

function same(argv: string[], options: Omit<OrchOptions, "timeoutMs">, warm = true) {
  const expected = cold(argv, options);
  const got = runOrchPython(argv, { ...options, timeoutMs: PROCESS_HANG_TIMEOUT_MS });
  const { status, signal, stdout, stderr } = got;
  assert.deepEqual({ status, signal, stdout, stderr }, expected, argv.join(" "));
  assert.equal(got.warm, warm && warmHost, argv.join(" "));
  return got;
}

const check = ["check", "--assets", "a.yaml"];
const BROKEN = "providers:\n  - id: claude\n    status: bogus\n";
const broken = ["check", "--assets", "broken.yaml"];
const role = ["--role", "implementer", "--complexity", "standard", "--risk", "low"];
const offer = ["--assets", "a.yaml", "--available", "claude:claude-sonnet-5-5"];
const select = ["select", ...role, "--ref", "#7", ...offer];

await test("check, select, tick and errors answer as a cold interpreter does", () => {
  const at = box("commands");
  const tick = ["tick", "--plans-dir", "plans", "--snapshot", "snapshot.json", "--assets"];
  same(check, at);
  same([...check, "--full"], at);
  assert.match(same(["select", ...role, ...offer], at).stdout, /^action: dispatch /u);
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
  for (const TZ of ["UTC", "Etc/GMT+7"])
    same(["select", ...role, ...offer], { cwd: one.cwd, env: { ...one.env, TZ } });
  same(check, { cwd: one.cwd, env: { ...one.env, LANG: "C.UTF-8", AO_NATIVE: "0" } });
  same(check, { cwd: one.cwd, env: { ...one.env, LANG: "C" } });
  same(check, { cwd: one.cwd, env: { HOME: one.env.HOME, PATH: one.env.PATH, AO_NATIVE: "0" } });
});

await test("the non-isolated form answers as `python3 orch.py`", () => {
  const shared = box("shared");
  const at = { ...shared, env: { ...shared.env, PYTHONDONTWRITEBYTECODE: "1" } };
  const done = spawnSync("python3", [orch, ...check], { ...at, encoding: "utf8" });
  const got = runOrchPython(check, {
    ...at,
    timeoutMs: PROCESS_HANG_TIMEOUT_MS,
    isolated: false,
    input: "",
  });
  assert.deepEqual(
    [got.status, got.stdout, got.stderr, got.warm],
    [done.status, done.stdout, done.stderr, warmHost],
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
  assert.equal(
    runOrchPython(check, { ...at, timeoutMs: PROCESS_HANG_TIMEOUT_MS, cold: true }).warm,
    false,
  );
  const missing = { cwd: join(base, "gone"), env: at.env, timeoutMs: PROCESS_HANG_TIMEOUT_MS };
  assert.equal(runOrchPython(check, missing).warm, false);
});

async function gone(pid: number): Promise<boolean> {
  for (let tries = 0; tries < 200 && existsSync(`/proc/${pid}`); tries++) await sleep(25);
  return !existsSync(`/proc/${pid}`);
}

await test("a failure keeps no state, a timeout recycles and close leaves no process", async () => {
  const at = box("recycle");
  assert.equal(same(broken, at).status, 1);
  if (!warmHost) return assert.equal(orchPythonWorkerPid(), undefined);
  const pid = orchPythonWorkerPid();
  assert.ok(pid !== undefined);
  same(check, at);
  assert.equal(orchPythonWorkerPid(), pid);
  const late = runOrchPython(check, { ...at, timeoutMs: 1 }); // timeout-contract: expect the caller budget to expire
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
  if (!warmHost) return;
  const at = box("exit");
  const script = `
    const worker = await import(${JSON.stringify(worker)});
    worker.runOrchPython(["check"], { cwd: ".", env: process.env, timeoutMs: 60000 });
    console.log(worker.orchPythonWorkerPid());`;
  const done = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: at.cwd,
    env: { ...at.env },
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(done.status, 0, done.stderr);
  assert.ok(Number(done.stdout) > 0, done.stdout);
  assert.ok(await gone(Number(done.stdout)));
});

function which(script: string): string {
  return spawnSync("sh", ["-c", script], { encoding: "utf8" }).stdout.trim();
}

function executable(dir: string, name: string, body: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), body);
  chmodSync(join(dir, name), 0o755);
  return `${dir}:${process.env.PATH}`;
}

function repository(name: string) {
  const at = box(name);
  const git = which("command -v git");
  const shim = `#!/bin/sh
if [ -n "$LOCALE_LOG" ]; then echo "\${LC_CTYPE-unset}" >>"$LOCALE_LOG"; fi
if [ -n "$SLOW_GIT" ]; then
  sleep 30 &
  server=$(sed -n 's/^PPid:[[:space:]]*//p' "/proc/$PPID/status")
  echo "$PPID $$ $! $server" >"$SLOW_GIT.tmp"
  mv "$SLOW_GIT.tmp" "$SLOW_GIT"
  if [ -n "$KILL_SERVER" ]; then kill -9 "$server"; fi
  wait
fi
exec ${git} "$@"
`;
  const PATH = executable(join(at.cwd, "bin"), "git", shim);
  for (const args of [
    ["init", "-q"],
    ["remote", "add", "origin", "https://github.com/acme/orchard.git"],
  ])
    assert.equal(spawnSync(git, args, at).status, 0);
  return { cwd: at.cwd, env: { ...at.env, PATH } };
}

async function written(path: string): Promise<number[]> {
  for (let tries = 0; tries < 800 && !existsSync(path); tries++) await sleep(25);
  return readFileSync(path, "utf8").trim().split(" ").map(Number);
}

async function allGone(pids: number[]): Promise<void> {
  assert.equal(pids.length, 4);
  for (const pid of pids)
    assert.ok(pid > 0 && (await gone(pid)), `${pid} of ${pids.join()} survived`);
}

await test("git sees the LC_CTYPE a cold interpreter would give it", () => {
  const at = repository("locale");
  const locales = [
    { LANG: "C", LC_CTYPE: "C" },
    { LANG: "C", LC_CTYPE: undefined },
    { LANG: "C", LC_ALL: "C", LC_CTYPE: "C" },
    { LANG: "C.UTF-8", LC_CTYPE: "POSIX" },
  ];
  for (const [index, locale] of locales.entries()) {
    const seen = ["cold", "warm"].map((mode) => {
      const log = join(at.cwd, `${mode}-${index}.log`);
      const env = { ...at.env, ...locale, LOCALE_LOG: log };
      if (mode === "cold") cold(select, { cwd: at.cwd, env });
      else runOrchPython(select, { cwd: at.cwd, env, timeoutMs: PROCESS_HANG_TIMEOUT_MS });
      return readFileSync(log, "utf8");
    });
    assert.notEqual(seen[0], "");
    assert.equal(seen[1], seen[0], JSON.stringify(locale));
  }
  const env = { ...at.env, LANG: "C", LC_CTYPE: "C", PYTHONCOERCECLOCALE: "0" };
  same(select, { cwd: at.cwd, env }, false);
});

await test("a timeout or a killed server leaves no Python or git process behind", async () => {
  if (!warmHost) return;
  const at = repository("groups");
  for (const [mode, code] of [
    ["timeout", "ETIMEDOUT"],
    ["killed", "EPROTO"],
  ] as const) {
    const pids = join(at.cwd, `${mode}.pids`);
    const env = { ...at.env, SLOW_GIT: pids, ...(mode === "killed" && { KILL_SERVER: "1" }) };
    const limit = mode === "timeout" ? 3000 : 60_000;
    const got = runOrchPython(select, { cwd: at.cwd, env, timeoutMs: limit });
    assert.equal(got.warm, true);
    assert.equal((got.error as NodeJS.ErrnoException).code, code);
    await allGone(await written(pids));
    same(select, at);
  }
});

await test("killing the calling process mid-call leaves no Python or git process behind", async () => {
  if (!warmHost) return;
  const at = repository("parent");
  const pids = join(at.cwd, "pids");
  const script = `
    const worker = await import(${JSON.stringify(worker)});
    const argv = ${JSON.stringify(select)};
    worker.runOrchPython(argv, { cwd: ".", env: process.env });`;
  const caller = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: at.cwd,
    env: { ...at.env, SLOW_GIT: pids },
    stdio: "ignore",
  });
  const running = await written(pids);
  caller.kill("SIGKILL");
  await allGone(running);
});

function scripted(name: string, program: string) {
  const at = box(name);
  writeFileSync(join(at.cwd, "orch_core.py"), "");
  writeFileSync(join(at.cwd, "orch.py"), program);
  return { ...at, script: join(at.cwd, "orch.py") };
}

await test("output past the buffer limit stops the command as spawnSync does", () => {
  const program = `
import pathlib, sys, time
half = "x" * int(sys.argv[1])
sys.stdout.write(half)
sys.stdout.flush()
sys.stderr.write(half)
sys.stderr.flush()
time.sleep(1)
pathlib.Path(sys.argv[2]).write_text("")
`;
  const at = scripted("overflow", program);
  for (const size of ["3000000", "600000"]) {
    const marker = join(at.cwd, `marker-${size}`);
    const expected = spawnSync("python3", ["-I", at.script, size, marker], {
      ...at,
      encoding: "utf8",
    });
    const got = runOrchPython([size, marker], { ...at, timeoutMs: PROCESS_HANG_TIMEOUT_MS });
    assert.equal((expected.error as NodeJS.ErrnoException).code, "ENOBUFS");
    assert.equal((got.error as NodeJS.ErrnoException).code, "ENOBUFS");
    assert.deepEqual(
      [got.status, got.signal, got.warm],
      [expected.status, expected.signal, warmHost],
    );
    assert.equal(existsSync(marker), false, size);
  }
  const marker = join(at.cwd, "marker-small");
  same(["100", marker], at);
  assert.equal(existsSync(marker), true);
});

await test("a server holding more than 1024 descriptors still answers", () => {
  const at = box("descriptors");
  const python = which('python3 -I -c "import sys; print(sys.executable)"');
  const shim = `#!${python} -I
import os, resource, sys
soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
resource.setrlimit(resource.RLIMIT_NOFILE, (max(soft, 4096), hard))
null = os.open(os.devnull, os.O_RDONLY)
for number in range(3, 1101):
    if number != null:
        os.dup2(null, number)
os.execv(${JSON.stringify(python)}, [${JSON.stringify(python)}, *sys.argv[1:]])
`;
  const PATH = executable(join(at.cwd, "bin"), "python3", shim);
  assert.equal(same(["--help"], { cwd: at.cwd, env: { ...at.env, PATH } }).status, 0);
});

await test("a zero or absent timeout means none and a bad one fails as spawnSync does", () => {
  const at = box("limits");
  const expected = cold(["--help"], at);
  for (const limit of [{ timeoutMs: 0 }, {}]) {
    const got = runOrchPython(["--help"], { ...at, ...limit });
    const { status, signal, stdout, stderr } = got;
    assert.deepEqual({ status, signal, stdout, stderr }, expected);
    assert.equal(got.warm, warmHost);
  }
  for (const timeoutMs of [-1, 1.5, Number.POSITIVE_INFINITY, Number.NaN])
    assert.throws(() => runOrchPython(["--help"], { ...at, timeoutMs }), {
      code: "ERR_OUT_OF_RANGE",
    });
});

await test("a cwd with a link before `..` is the one the kernel enters", () => {
  const at = scripted("links", "import os\nprint(os.getcwd())\n");
  const child = join(at.cwd, "nested/child");
  mkdirSync(child, { recursive: true });
  writeFileSync(join(at.cwd, "nested/a.yaml"), BROKEN);
  symlinkSync(child, join(at.cwd, "link"));
  const cwd = `${at.cwd}/link/..`;
  assert.equal(same([], { ...at, cwd }).stdout, `${realpathSync(join(at.cwd, "nested"))}\n`);
  assert.equal(same(check, { cwd, env: at.env }).status, 1);
  symlinkSync(join(at.cwd, "absent"), join(at.cwd, "dangling"));
  symlinkSync(join(at.cwd, "loop"), join(at.cwd, "loop"));
  for (const name of ["dangling", "loop", "a.yaml"])
    same(check, { cwd: join(at.cwd, name), env: at.env }, false);
});

await test("a non-isolated call writes bytecode exactly when python3 would", () => {
  for (const [index, value] of ["0", "", undefined, "1"].entries()) {
    const at = scripted(`bytecode-${index}`, "import helper\nprint(helper.VALUE)\n");
    writeFileSync(join(at.cwd, "helper.py"), "VALUE = 7\n");
    const cache = join(at.cwd, "__pycache__");
    const options = { ...at, env: { ...at.env, PYTHONDONTWRITEBYTECODE: value } };
    const done = spawnSync("python3", [at.script], { ...options, encoding: "utf8" });
    assert.equal(done.stdout, "7\n");
    const cached = existsSync(cache);
    assert.equal(cached, value !== "1");
    rmSync(cache, { recursive: true, force: true });
    const got = runOrchPython([], { ...options, isolated: false });
    assert.deepEqual(
      [got.status, got.signal, got.stdout, got.stderr, got.warm],
      [done.status, done.signal, done.stdout, done.stderr, value === "1" && warmHost],
    );
    assert.equal(existsSync(cache), cached);
  }
});

await test("arguments and variables too large for execve fail as spawnSync does", () => {
  const at = box("large");
  const page = Number(which("getconf PAGESIZE")) || 4096;
  const middle = "x".repeat(140_000);
  const huge = "x".repeat(Math.max(140_000, 32 * page + 4096));
  const part = "x".repeat(50_000);
  const parts = { BIG_A: part, BIG_B: part, BIG_C: part };
  for (const [argv, extra] of [
    [[...check, middle], {}],
    [check, { BIG: middle }],
    [[...check, huge], {}],
    [check, { BIG: huge }],
    [check, parts],
  ] as const) {
    const options = { cwd: at.cwd, env: { ...at.env, ...extra } };
    const done = spawnSync("python3", ["-I", orch, ...argv], { ...options, encoding: "utf8" });
    const got = same([...argv], options, false);
    assert.equal(
      (got.error as NodeJS.ErrnoException | undefined)?.code,
      (done.error as NodeJS.ErrnoException | undefined)?.code,
    );
  }
  same(check, { cwd: at.cwd, env: { ...at.env, SMALL: "x".repeat(4096) } });
});

await test("a PATH entry with `..` or a replaced python3 runs the one spawnSync finds", () => {
  const at = box("shims");
  const child = join(at.cwd, "nested/child");
  mkdirSync(child, { recursive: true });
  symlinkSync(child, join(at.cwd, "link"));
  const stub = "#!/bin/sh\necho shim\nexit 7\n";
  executable(join(at.cwd, "nested"), "python3", stub);
  const linked = { ...at.env, PATH: `${at.cwd}/link/..:${process.env.PATH}` };
  assert.equal(same(check, { cwd: at.cwd, env: linked }, false).status, 7);
  const real = `#!/bin/sh\nexec ${which("command -v python3")} "$@"\n`;
  const PATH = executable(join(at.cwd, "bin"), "python3", real);
  same(check, { cwd: at.cwd, env: { ...at.env, PATH } });
  executable(join(at.cwd, "bin"), "python3", stub);
  assert.equal(same(check, { cwd: at.cwd, env: { ...at.env, PATH } }, false).status, 7);
});

await test("a non-isolated call runs usercustomize exactly when python3 would", () => {
  const version = which(`python3 -c 'import sys; print("%d.%d" % sys.version_info[:2])'`);
  const custom = box("custom");
  const site = join(custom.cwd, `.local/lib/python${version}/site-packages`);
  mkdirSync(site, { recursive: true });
  writeFileSync(join(site, "usercustomize.py"), 'print("customized")\n');
  const state = box("state");
  mkdirSync(join(state.cwd, ".local/state"), { recursive: true });
  const linked = box("linked-local");
  symlinkSync(join(custom.cwd, ".local"), join(linked.cwd, ".local"));
  for (const [at, extra, marked, warm] of [
    [custom, {}, true, false],
    [custom, { PYTHONNOUSERSITE: "1" }, false, true],
    [state, {}, false, true],
    [linked, {}, true, false],
    [state, { HOME: undefined }, false, false],
  ] as const) {
    const env = { ...at.env, PYTHONDONTWRITEBYTECODE: "1", ...extra };
    const options = { cwd: at.cwd, env };
    const done = spawnSync("python3", [orch, ...check], { ...options, encoding: "utf8" });
    const got = runOrchPython(check, { ...options, isolated: false });
    assert.equal(done.stdout.startsWith("customized\n"), marked);
    assert.deepEqual(
      [got.status, got.signal, got.stdout, got.stderr, got.warm],
      [done.status, done.signal, done.stdout, done.stderr, warm && warmHost],
    );
  }
});

await test("a timeout keeps the answer of a SIGTERM handler", () => {
  const program = `
import signal, subprocess, sys, time
mode = sys.argv[1]
child = subprocess.Popen(["sleep", "3"]) if mode == "grandchild" else None
def stop(*_):
    time.sleep(0.2)
    if mode == "loud":
        print("late", flush=True)
    sys.exit(43 if child and child.poll() is None else 42)
signal.signal(signal.SIGTERM, stop)
print("before", flush=True)
time.sleep(20)
`;
  const at = scripted("handler", program);
  for (const [mode, status] of [
    ["quiet", 42],
    ["loud", 120],
    ["grandchild", 43],
  ] as const) {
    const options = { cwd: at.cwd, env: at.env };
    const done = spawnSync("python3", ["-I", at.script, mode], {
      ...options,
      encoding: "utf8",
      timeout: 1500, // timeout-contract: exercise expiration in the direct oracle
    });
    const got = runOrchPython([mode], { ...at, timeoutMs: 1500 }); // timeout-contract: exercise expiration in the warm oracle
    assert.deepEqual(
      [got.status, got.signal, got.stdout, got.stderr, got.warm],
      [done.status, done.signal, done.stdout, done.stderr, warmHost],
    );
    assert.deepEqual([done.status, done.signal, done.stdout], [status, null, "before\n"]);
    assert.equal((got.error as NodeJS.ErrnoException).code, "ETIMEDOUT");
    assert.equal((done.error as NodeJS.ErrnoException).code, "ETIMEDOUT");
  }
});

await test("a command that ignores SIGTERM is killed with its children", async () => {
  if (!warmHost) return;
  const program = `
import os, signal, subprocess, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
child = subprocess.Popen(["sleep", "30"])
with open("pids.tmp", "w") as out:
    out.write(f"{os.getpid()} {child.pid} {os.getppid()}")
os.rename("pids.tmp", "pids")
time.sleep(30)
`;
  const at = scripted("stubborn", program);
  const got = runOrchPython([], { ...at, timeoutMs: 1500 }); // timeout-contract: exercise expiration during stdin transfer
  assert.deepEqual([got.status, got.signal, got.warm], [null, "SIGKILL", true]);
  assert.equal((got.error as NodeJS.ErrnoException).code, "ETIMEDOUT");
  const pids = await written(join(at.cwd, "pids"));
  assert.equal(pids.length, 3);
  for (const pid of pids) assert.ok(await gone(pid), `${pid} survived`);
});

await test("the whole file passes with the kill switch on", () => {
  if (!warmHost) return;
  const env: NodeJS.ProcessEnv = { ...process.env, TEST_ORACLE_COLD: "1" };
  delete env.NODE_TEST_CONTEXT;
  const done = spawnSync(process.execPath, [import.meta.filename], {
    env,
    encoding: "utf8",
    timeout: 300_000,
  });
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.match(done.stdout, /fail 0\b/u);
});
