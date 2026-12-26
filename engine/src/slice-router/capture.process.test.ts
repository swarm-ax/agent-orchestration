import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  symlinkSync,
  truncateSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";

import { signalGroup } from "../lifecycle-supervisor.ts";

const root = new URL("../../../", import.meta.url).pathname;
const cli = join(root, "engine/src/main.ts");
const scripts = join(root, "skills/agent-orchestration/scripts");
const captureEval = `import { main } from ${JSON.stringify(cli)}; process.argv.splice(1, 0, "engine"); process.exitCode = await main();`;
const captureEngine = `#!/bin/sh
if [ "${"${_AO_CAPTURE:-}"}" = 1 ]; then
  exec "${process.execPath}" --input-type=module --eval '${captureEval}' -- "$@"
fi
exec "${process.execPath}" "${join(root, "engine/src/cli.ts")}" "$@"
`;

void test("capture-only records raw arguments without invoking any command", (t) => {
  const home = mkdtempSync(join(tmpdir(), "ao-capture-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = join(home, "state");
  const dir = join(state, "agent-orchestration");
  const argv = ["dispatch-check", "--token", "synthetic-one", "--authorization=synthetic-two"];
  const run = (env: Record<string, string>) =>
    spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `import { main } from ${JSON.stringify(cli)}; process.argv = ["node", "engine", ...${JSON.stringify(argv)}]; process.exitCode = await main(() => { throw Error("unexpected routing"); });`,
      ],
      {
        cwd: home,
        env: { HOME: home, XDG_STATE_HOME: state, PATH: "/usr/bin:/bin", ...env },
        timeout: 5000,
      },
    );
  const off = run({ _AO_CAPTURE: "1" });
  assert.equal(existsSync(dir), false);
  assert.equal(off.status, 0, off.stderr.toString());

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const marker = join(dir, "capture-calls.enabled");
  writeFileSync(marker, "", { mode: 0o600 });
  const on = run({ _AO_CAPTURE: "1", TEST_UNRECORDED: "synthetic-env" });
  assert.equal(on.status, 0, on.stderr.toString());
  assert.equal(on.stdout.length + on.stderr.length, 0);
  const rows = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
  assert.equal(rows.length, 1);
  const raw = readFileSync(join(dir, rows[0] ?? ""), "utf8");
  assert.equal(raw.includes("synthetic-"), false);
  const { command, cwd } = JSON.parse(raw) as { command: string; cwd: string };
  assert.equal(command, argv[0]);
  assert.equal(cwd, home);
  const destination = join(dir, rows[0] ?? "");
  chmodSync(marker, 0o644);
  const mode = run({ _AO_CAPTURE: "1" });
  assert.equal(mode.status, 0);
  assert.equal(readFileSync(destination, "utf8"), raw);
  chmodSync(marker, 0o600);
  rmSync(destination);
  const protectedFile = join(home, "protected");
  writeFileSync(protectedFile, "original");
  symlinkSync(protectedFile, destination);
  assert.equal(run({ _AO_CAPTURE: "1" }).status, 0);
  assert.equal(readFileSync(protectedFile, "utf8"), "original");
  rmSync(destination);
  writeFileSync(destination, "", { mode: 0o600 });
  truncateSync(destination, 8 * 1024 * 1024);
  assert.equal(run({ _AO_CAPTURE: "1" }).status, 0);
  assert.equal(readFileSync(destination).length, 8 * 1024 * 1024);
});

function box(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "ao-capture-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const state = join(home, "state");
  const dir = join(state, "agent-orchestration");
  const local = join(home, "scripts");
  cpSync(scripts, local, { recursive: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const cache = join(home, "cache");
  const env = {
    HOME: home,
    TMPDIR: home,
    XDG_STATE_HOME: state,
    PATH: "/usr/bin:/bin",
    AO_BIN_CACHE_DIR: cache,
    AO_ENGINE_INSTALL: "off",
    PYTHONDONTWRITEBYTECODE: "1",
  };
  const launcher = join(local, "orch");
  const oracle = join(local, "orch.py");
  const marker = () => writeFileSync(join(dir, "capture-calls.enabled"), "", { mode: 0o600 });
  const probe = (contents: string, verified = true) => {
    const target =
      process.platform === "darwin"
        ? "darwin-arm64"
        : process.arch === "arm64"
          ? "linux-arm64-musl"
          : "linux-x64-musl";
    const sha = createHash("sha256").update(contents).digest("hex");
    const entry = join(cache, "0.0.1", `${target}-${sha.slice(0, 12)}`);
    mkdirSync(entry, { mode: 0o700, recursive: true });
    const file = join(entry, "orch");
    writeFileSync(file, contents, { mode: 0o700 });
    const meta = spawnSync(
      "/bin/sh",
      [
        "-c",
        'os=$1; . "$2"; metadata "$3"',
        "metadata",
        process.platform === "darwin" ? "Darwin" : "Linux",
        join(local, "orch-launcher.sh"),
        file,
      ],
      { env, encoding: "utf8" },
    );
    assert.equal(meta.status, 0, meta.stderr);
    if (verified) writeFileSync(`${file}.verified`, `${sha} ${meta.stdout}`, { mode: 0o600 });
    writeFileSync(join(local, "engine.txt"), `0.0.1 ${target} ${sha}\n`);
  };
  const run = (argv: string[], input?: Buffer, file = launcher) => {
    const result = spawnSync(file, argv, { cwd: home, env, input, timeout: 7000 });
    assert.equal(result.error, undefined);
    return [result.status, result.stdout, result.stderr] as const;
  };
  const records = () =>
    readdirSync(dir)
      .filter((file) => file.endsWith(".jsonl"))
      .flatMap((file) => readFileSync(join(dir, file), "utf8").trim().split("\n"));
  return { home, env, dir, launcher, oracle, probe, marker, run, records };
}

void test("the verified capture process cannot change Python's answer", (t) => {
  const { home, oracle, probe, marker, run } = box(t);
  const args = ["dispatch-check", "--help"];
  const expected = run(args);
  assert.equal(expected[0], 0);
  marker();
  assert.deepEqual(run(args), expected); // binary missing
  probe("#!/bin/sh\nexit 127\n", false);
  assert.deepEqual(run(args), expected); // binary rejected by the verifier
  probe('#!/bin/sh\necho tried > "$HOME/attempt"\nkill -SEGV "$$"\n');
  assert.deepEqual(run(args), expected);
  assert.equal(existsSync(join(home, "attempt")), true);
  assert.deepEqual(run(["-B", oracle, ...args], undefined, "/usr/bin/python3"), expected);
  probe("#!/bin/sh\nexec sleep 30\n");
  const start = performance.now();
  assert.deepEqual(run(args), expected);
  assert.ok(performance.now() - start < 7000);
});

void test("the real launcher and the direct Python entry each capture once", (t) => {
  const { oracle, probe, marker, run, records } = box(t);
  probe(captureEngine);
  const args = ["dispatch-check", "--help"];
  const expected = run(args);
  assert.deepEqual(records(), []);
  marker();
  assert.deepEqual(run(args), expected);
  assert.equal(records().length, 1);
  assert.deepEqual(run(["-B", oracle, ...args], undefined, "/usr/bin/python3"), expected);
  assert.equal(records().length, 2);
  run(["operator-turn", "--help"]);
  run(["discover", "--hook"]);
  assert.equal(records().length, 2);
});

void test("staged, oversized and slow stdin arrive at Python byte for byte", async (t) => {
  const { home, env, launcher, oracle, probe, marker, run, records } = box(t);
  probe(captureEngine);
  writeFileSync(oracle, "import sys\nsys.stdout.buffer.write(sys.stdin.buffer.read())\n");
  marker();
  const args = ["dispatch-check", "--observed", "-"];
  const inputs = [
    Buffer.alloc(0),
    Buffer.from([0, 0xff, 0x80, 0x61, 0x0a]),
    Buffer.alloc(256 * 1024 + 1, 0xab),
  ];
  for (const input of inputs) assert.deepEqual(run(args, input), [0, input, Buffer.alloc(0)]);
  assert.equal(records().length, 2);
  const child = spawn(launcher, args, { cwd: home, env, stdio: ["pipe", "pipe", "pipe"] });
  const output: Buffer[] = [];
  const error: Buffer[] = [];
  child.stdout.on("data", (data: Buffer) => output.push(data));
  child.stderr.on("data", (data: Buffer) => error.push(data));
  const closed = once(child, "close");
  child.stdin.write(Buffer.from([0, 0xff]));
  await setTimeout(1150);
  child.stdin.end(Buffer.from([0x80, 0x61]));
  assert.deepEqual(await closed, [0, null]);
  assert.deepEqual(Buffer.concat(output), Buffer.from([0, 0xff, 0x80, 0x61]));
  assert.deepEqual(error, []);
  assert.equal(records().length, 2);
  assert.equal(
    readdirSync(home).some((name) => name.startsWith("ao-capture.")),
    false,
  );
});

void test("released writes and capture-only writes each execute once", (t) => {
  const { home, oracle, probe, marker, run, records } = box(t);
  probe(captureEngine);
  marker();
  const plan =
    "# Plan\n\n## Current state\nOwner thread: t-1\n\n" +
    "| ID | Item | State | PR / issue | Needs owner | Threads | Note | After | Updated |\n" +
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |\n" +
    "| a | First | pending | #1 | no |  | old |  |  |\n";
  const planPath = join(home, "p.md");
  writeFileSync(planPath, plan);
  const item = run(["item", "p.md", "a", "--note", "new", "--now", "2026-03-02T12:00:00+00:00"]);
  assert.equal(item[0], 0, item[2].toString());
  assert.equal(readFileSync(planPath, "utf8").split("| new |").length, 2);
  const log = run([
    "log",
    "--event",
    "friction",
    "--ledger",
    "ledger.jsonl",
    "--repo",
    "fixture",
    "--ref",
    "i-1",
    "--note",
    "synthetic",
  ]);
  assert.equal(log[0], 0, log[2].toString());
  assert.equal(readFileSync(join(home, "ledger.jsonl"), "utf8").trim().split("\n").length, 1);
  writeFileSync(oracle, "with open('dispatch-effect', 'a') as f: f.write('once\\n')\n");
  const dispatch = run(["dispatch-check", "--ref", "synthetic"]);
  assert.equal(dispatch[0], 0, dispatch[2].toString());
  assert.equal(readFileSync(join(home, "dispatch-effect"), "utf8"), "once\n");
  assert.equal(records().length, 3);
});

void test("concurrent records remain complete", async (t) => {
  const { home, env, marker, records } = box(t);
  marker();
  const children = Array.from({ length: 8 }, (_, at) =>
    spawn(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        captureEval,
        "--",
        "dispatch-check",
        "--ref",
        `fixture-${at}`,
      ],
      {
        cwd: home,
        env: { ...env, _AO_CAPTURE: "1" },
        stdio: "ignore",
      },
    ),
  );
  for (const result of await Promise.all(children.map((child) => once(child, "close"))))
    assert.deepEqual(result, [0, null]);
  const inputs = records().map((line) => (JSON.parse(line) as { argv: string[] }).argv[1]);
  assert.equal(new Set(inputs).size, children.length);
});

/** Reads its input, says so in the file `ready` and stays until a signal. */
const waiting = `import os, sys, time
sys.stdin.buffer.read(int(sys.argv[-1]))
open("ready", "w").close()
time.sleep(30)
`;

void test("a signal ends a call with staged stdin as it ends Python", async (t) => {
  const { home, env, launcher, oracle, probe, marker } = box(t);
  probe(captureEngine);
  marker();
  writeFileSync(oracle, waiting);
  const ready = join(home, "ready");
  // "all": the input ended, so Python replaced the supervisor. "part": it is Python's parent.
  for (const [feed, group, signal] of [
    ["all", false, "SIGTERM"],
    ["part", false, "SIGTERM"],
    ["part", false, "SIGINT"],
    ["part", false, "SIGHUP"],
    ["part", true, "SIGTERM"],
    ["part", true, "SIGINT"],
  ] as const) {
    rmSync(ready, { force: true });
    const child = spawn(launcher, ["dispatch-check", "--observed", "-", "3"], {
      cwd: home,
      env,
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    const { pid } = child;
    assert.ok(pid !== undefined);
    const closed = once(child, "close", { signal: AbortSignal.timeout(20_000) });
    child.stdin.write("abc");
    if (feed === "all") child.stdin.end();
    try {
      for (let at = 0; at < 1000 && !existsSync(ready); at++) await setTimeout(10);
      assert.ok(existsSync(ready));
      assert.ok(group ? signalGroup(pid, signal) : process.kill(pid, signal));
      assert.deepEqual(await closed, [null, signal], `${feed} ${group} ${signal}`);
    } finally {
      signalGroup(pid, "SIGKILL");
    }
  }
});

void test("a call Python ends with a signal reports that signal", (t) => {
  const { home, env, launcher, oracle, probe, marker } = box(t);
  probe(captureEngine);
  marker();
  const input = Buffer.alloc(256 * 1024 + 1);
  for (const name of ["SIGKILL", "SIGTERM"] as const) {
    writeFileSync(oracle, `import os, signal\nos.kill(os.getpid(), signal.${name})\n`);
    const { status, signal, stderr } = spawnSync(launcher, ["dispatch-check", "--observed", "-"], {
      cwd: home,
      env,
      input,
      timeout: 20_000,
    });
    assert.deepEqual([status, signal, stderr.toString()], [null, name, ""]);
  }
});

const nonblocking = `import os, subprocess, sys, time
read, write = os.pipe()
os.set_blocking(read, False)
child = subprocess.Popen([sys.argv[1], "dispatch-check", "--observed", "-"], stdin=read, stdout=subprocess.PIPE)
for part, pause in ((b"one", 1.5), (b"two", 0.5), (b"three", 0)):
    os.write(write, part)
    time.sleep(pause)
os.close(write)
sys.stdout.buffer.write(child.communicate()[0])
sys.exit(child.returncode)
`;

void test("a non-blocking pipe loses no byte, and an unusable TMPDIR says nothing", (t) => {
  const { env, launcher, oracle, probe, marker, run } = box(t);
  probe(captureEngine);
  marker();
  writeFileSync(oracle, "import sys\nsys.stdout.buffer.write(sys.stdin.buffer.read())\n");
  assert.deepEqual(run(["-c", nonblocking, launcher], undefined, "/usr/bin/python3"), [
    0,
    Buffer.from("onetwothree"),
    Buffer.alloc(0),
  ]);
  env.TMPDIR = join(env.HOME, "absent");
  const input = Buffer.from("abc");
  assert.deepEqual(run(["dispatch-check", "--from=-"], input), [0, input, Buffer.alloc(0)]);
});

void test("the caller's descriptor 3 reaches Python with or without the binary", (t) => {
  const { home, env, launcher, oracle, probe, marker } = box(t);
  marker();
  writeFileSync(oracle, "import os\nprint(os.read(3, 9).decode(), end='')\n");
  const call = (...args: string[]) => {
    const result = spawnSync("/bin/sh", ["-c", '"$@" 3<given', "sh", launcher, ...args], {
      cwd: home,
      env,
      input: "x",
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, "given", ""]);
  };
  writeFileSync(join(home, "given"), "given");
  call("dispatch-check");
  probe(captureEngine);
  call("dispatch-check");
  call("dispatch-check", "--from=-");
});

void test("an inherited capture mark does not silence the engine's own commands", (t) => {
  const { home, env, probe, run } = box(t);
  probe('#!/bin/sh\nprintf "%s" "${_AO_CAPTURE-unset}"\n');
  Object.assign(env, { _AO_CAPTURE: "1" });
  for (const args of [["log"], ["discover"]])
    assert.equal(run(args)[1].toString(), "unset", `${args[0]} in ${home}`);
});

void test("an abandoned lock and a readable state folder do not stop the record", (t) => {
  const { dir, probe, marker, run, records } = box(t);
  probe(captureEngine);
  marker();
  chmodSync(dir, 0o755);
  run(["dispatch-check", "--help"]);
  assert.equal(records().length, 1);
  const day = readdirSync(dir).find((name) => name.endsWith(".jsonl")) ?? "";
  const lock = join(dir, `${day}.lock`);
  mkdirSync(lock);
  run(["dispatch-check", "--help"]);
  assert.equal(records().length, 1);
  utimesSync(lock, new Date(0), new Date(Date.now() - 60_000));
  run(["dispatch-check", "--help"]);
  assert.equal(records().length, 2);
});
