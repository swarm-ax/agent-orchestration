import { spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { constants as system } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";

const root = join(import.meta.dirname, "../..");
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const bridge = join(root, "engine/bridge.py");

const SERVER = String.raw`
import base64, gc, json, os, select, signal, sys, tempfile, threading, time, traceback, types
from importlib import util

orch, bridge = sys.argv[1:]
scripts = os.path.dirname(orch)
core_path = os.path.join(scripts, "orch_core.py")
started = dict(os.environ)
real_spec, real_module = util.spec_from_file_location, util.module_from_spec


def load(name, path):
    spec = real_spec(name, path)
    module = real_module(spec)
    spec.loader.exec_module(module)
    return module


load("bridge", bridge)._reuse_catalog_lookups()
core = load("orch_core", core_path)
for file in sorted(os.listdir(scripts)):
    if file.startswith("orch_") and file.endswith(".py") and file != "orch_core.py":
        try:
            core._sibling_module(file[:-3])
        except ImportError:
            pass
with open(orch, "rb") as source:
    launcher = compile(source.read(), orch, "exec")
preloaded = types.SimpleNamespace(
    loader=types.SimpleNamespace(exec_module=lambda module: None), cached=None)


def spec_once(name, path, *args, **options):
    if (name, path) != ("orch_core", core_path):
        return real_spec(name, path, *args, **options)
    util.spec_from_file_location = real_spec
    return preloaded


def module_once(spec):
    if spec is not preloaded:
        return real_module(spec)
    util.module_from_spec = real_module
    return core


def run(request, out, err, protocol):
    os.close(protocol)
    read, write = os.pipe()
    os.close(write)
    for source, target in ((read, 0), (out, 1), (err, 2)):
        os.dup2(source, target)
    os.close(read)
    os.environ.clear()
    os.environ.update(started)
    os.environ.update(request["env"])
    time.tzset()
    tempfile.tempdir = None
    os.umask(request["umask"])
    os.chdir(request["cwd"])
    sys.argv = [orch, *request["argv"]]
    if not request["isolated"]:
        sys.path.insert(0, scripts)
    util.spec_from_file_location, util.module_from_spec = spec_once, module_once
    main = types.ModuleType("__main__")
    main.__file__ = orch
    sys.modules["__main__"] = main
    try:
        exec(launcher, main.__dict__)
    except Exception as error:
        traceback.print_exception(type(error), error, error.__traceback__.tb_next)
        sys.exit(1)
    sys.exit(0)


def read_back(file):
    file.seek(0)
    return base64.b64encode(file.read()).decode("ascii")


gc.freeze()
protocol = os.dup(1)
os.dup2(2, 1)
assert threading.active_count() == 1
os.write(protocol, b"ready\n")
for line in sys.stdin.buffer:
    request = json.loads(line)
    with tempfile.TemporaryFile(dir="/tmp") as out, tempfile.TemporaryFile(dir="/tmp") as err:
        pid = os.fork()
        if pid == 0:
            run(request, out.fileno(), err.fileno(), protocol)
        handle = os.pidfd_open(pid)
        expired = not select.select([handle], [], [], request["timeout"])[0]
        if expired:
            os.kill(pid, signal.SIGKILL)
        os.close(handle)
        status = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
        reply = {"status": status, "expired": expired, "out": read_back(out), "err": read_back(err)}
    data = json.dumps(reply).encode("ascii") + b"\n"
    while data:
        data = data[os.write(protocol, data):]
`;

const THREAD = `
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { workerData } = require("node:worker_threads");
const { port, state, python, args, env } = workerData;
const flags = new Int32Array(state);
const send = (message) => {
  port.postMessage(message);
  Atomics.add(flags, 0, 1);
  Atomics.notify(flags, 0);
};
const child = spawn(python, args, { env, stdio: ["pipe", "pipe", "inherit"] });
Atomics.store(flags, 1, child.pid ?? 0);
createInterface({ input: child.stdout }).on("line", send);
child.stdin.on("error", () => {});
child.on("error", () => send(null));
child.on("close", () => {
  send(null);
  port.close();
});
port.on("message", (line) => child.stdin.write(line));
`;

const MAX_CALLS = 200;
const MAX_OUTPUT = 1024 * 1024;
const GRACE_MS = 30_000;
const COLD_TOKENS = new Set(["--foreground", "daemon", "hook", "operator-turn"]);
const forcedAtLoad = forced(process.env);

export type OrchOptions = {
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
  input?: string;
  isolated?: boolean;
  cold?: boolean;
  oracle?: string;
};

export type OrchRun = {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  error?: Error;
  warm: boolean;
};

type Server = {
  key: string;
  worker: Worker;
  port: MessageChannel["port1"];
  flags: Int32Array;
  calls: number;
};

let server: Server | undefined;

function forced(env: Record<string, string | undefined>): boolean {
  return env.AO_ORACLE_COLD === "1" || env.TEST_ORACLE_COLD === "1";
}

function findPython(path: string | undefined): string | undefined {
  for (const dir of (path ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) return undefined;
    const file = join(dir, "python3");
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch {
      continue;
    }
  }
  return undefined;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function needsCold(argv: readonly string[], options: OrchOptions): boolean {
  const { env, cwd, input, isolated = true } = options;
  const texts = [cwd, ...argv, ...Object.entries(env).flatMap(([k, v]) => [k, v ?? ""])];
  return (
    process.platform !== "linux" ||
    options.cold === true ||
    Boolean(options.oracle) ||
    forcedAtLoad ||
    forced(process.env) ||
    forced(env) ||
    (input !== undefined && input !== "") ||
    Boolean(env.ORCH_BIN) ||
    Boolean(env.AO_PYTHON_CLI) ||
    env._AO_LAUNCHER_PID !== undefined ||
    Object.keys(env).some((k) => k === "" || k.includes("=")) ||
    argv.some((arg) => COLD_TOKENS.has(arg) || arg.startsWith("--idempotency-key")) ||
    texts.some((text) => text.includes("\0") || !text.isWellFormed()) ||
    (!isolated &&
      Object.keys(env).some((k) => k.startsWith("PYTHON") && k !== "PYTHONDONTWRITEBYTECODE")) ||
    !isDirectory(cwd)
  );
}

export function closeOrchPythonWorker(): void {
  const closing = server;
  server = undefined;
  if (closing === undefined) return;
  const pid = Atomics.load(closing.flags, 1);
  if (pid > 0) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      return;
    }
  } else void closing.worker.terminate();
}

process.on("exit", closeOrchPythonWorker);

export function orchPythonWorkerPid(): number | undefined {
  return server === undefined ? undefined : Atomics.load(server.flags, 1) || undefined;
}

function reply(current: Server, seen: number, timeoutMs: number): string | undefined {
  if (Atomics.wait(current.flags, 0, seen, timeoutMs) === "timed-out") return undefined;
  const received = receiveMessageOnPort(current.port) as { message: unknown } | undefined;
  return typeof received?.message === "string" ? received.message : undefined;
}

function start(python: string, locale: Record<string, string>, key: string): Server | undefined {
  const { port1, port2 } = new MessageChannel();
  const state = new SharedArrayBuffer(8);
  const worker = new Worker(THREAD, {
    eval: true,
    execArgv: [],
    workerData: {
      port: port2,
      state,
      python,
      args: ["-I", "-B", "-c", SERVER, orch, bridge],
      env: locale,
    },
    transferList: [port2],
  });
  worker.unref();
  const current = { key, worker, port: port1, flags: new Int32Array(state), calls: 0 };
  server = current;
  if (reply(current, 0, GRACE_MS) === "ready") return current;
  closeOrchPythonWorker();
  return undefined;
}

function acquire(env: OrchOptions["env"]): Server | undefined {
  const python = findPython(env.PATH);
  if (python === undefined) return undefined;
  const locale: Record<string, string> = {};
  for (const name of ["LANG", "LC_ALL", "LC_CTYPE"]) {
    const value = env[name];
    if (value !== undefined) locale[name] = value;
  }
  const key = JSON.stringify([python, locale]);
  if (server !== undefined) {
    const died = receiveMessageOnPort(server.port) !== undefined;
    if (died || server.key !== key || server.calls >= MAX_CALLS) closeOrchPythonWorker();
  }
  return server ?? start(python, locale, key);
}

function signalName(number: number): NodeJS.Signals | null {
  const found = Object.entries(system.signals).find(([, value]) => value === number);
  return (found?.[0] as NodeJS.Signals | undefined) ?? null;
}

function failed(code: string, signal: NodeJS.Signals, stdout = "", stderr = ""): OrchRun {
  const error = Object.assign(new Error(`python oracle worker: ${code}`), { code });
  return { status: null, signal, stdout, stderr, error, warm: true };
}

function currentUmask(): number {
  const found = /^Umask:\s*([0-7]+)$/mu.exec(readFileSync("/proc/self/status", "utf8"));
  return found === null ? 0o022 : Number.parseInt(found[1] ?? "22", 8);
}

function ask(current: Server, argv: readonly string[], options: OrchOptions): OrchRun {
  current.calls += 1;
  const seen = Atomics.load(current.flags, 0);
  const request = {
    argv,
    cwd: resolve(options.cwd),
    env: options.env,
    umask: currentUmask(),
    timeout: options.timeoutMs / 1000,
    isolated: options.isolated ?? true,
  };
  current.port.postMessage(`${JSON.stringify(request)}\n`);
  const line = reply(current, seen, options.timeoutMs + GRACE_MS);
  if (line === undefined) {
    closeOrchPythonWorker();
    return failed("EPROTO", "SIGKILL");
  }
  const answer = JSON.parse(line) as {
    status: number;
    expired: boolean;
    out: string;
    err: string;
  };
  const out = Buffer.from(answer.out, "base64");
  const err = Buffer.from(answer.err, "base64");
  const [stdout, stderr] = [out.toString("utf8"), err.toString("utf8")];
  if (answer.expired) {
    closeOrchPythonWorker();
    return failed("ETIMEDOUT", "SIGTERM", stdout, stderr);
  }
  if (out.length > MAX_OUTPUT || err.length > MAX_OUTPUT)
    return failed("ENOBUFS", "SIGTERM", stdout, stderr);
  const status = answer.status < 0 ? null : answer.status;
  const signal = answer.status < 0 ? signalName(-answer.status) : null;
  return { status, signal, stdout, stderr, warm: true };
}

function cold(argv: readonly string[], options: OrchOptions): OrchRun {
  const { cwd, env, input, timeoutMs, isolated = true, oracle = "" } = options;
  const own = [...(isolated ? ["-I", "-B"] : []), orch];
  const [file, lead] = oracle === "" ? ["python3", own] : [oracle, []];
  const done = spawnSync(file, [...lead, ...argv], {
    cwd,
    env,
    input,
    encoding: "utf8",
    timeout: timeoutMs,
  });
  const { status, signal, stdout, stderr, error } = done;
  return { status, signal, stdout, stderr, ...(error && { error }), warm: false };
}

export function runOrchPython(argv: readonly string[], options: OrchOptions): OrchRun {
  if (needsCold(argv, options)) return cold(argv, options);
  const current = acquire(options.env);
  return current === undefined ? cold(argv, options) : ask(current, argv, options);
}
