import { spawnSync } from "node:child_process";
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { constants as system } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";

import { signalGroup } from "../src/lifecycle-supervisor.ts";
import { SERVER } from "./python-oracle-server.ts";

const root = join(import.meta.dirname, "../..");
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const bridge = join(root, "engine/bridge.py");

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
const child = spawn(python, args, { env, detached: true, stdio: ["pipe", "pipe", "inherit"] });
Atomics.store(flags, 1, child.pid ?? 0);
createInterface({ input: child.stdout }).on("line", (line) => {
  if (line.startsWith("child ")) Atomics.store(flags, 2, Number(line.slice(6)));
  else send(line);
});
child.stdin.on("error", () => {});
child.on("error", () => send(null));
child.on("close", () => {
  Atomics.store(flags, 1, 0);
  send(null);
  port.close();
});
port.on("message", (line) => child.stdin.write(line));
`;

const MAX_CALLS = 200;
const GRACE_MS = 30_000;
const MAX_EXEC_TEXT = 64 * 1024;
const MAX_EXEC_TOTAL = 128 * 1024;
const SHARED_PYTHON = new Set(["PYTHONDONTWRITEBYTECODE", "PYTHONNOUSERSITE"]);
const COLD_TOKENS = new Set(["--foreground", "daemon", "hook", "operator-turn"]);
const forcedAtLoad = forced(process.env);

export type OrchOptions = {
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs?: number;
  input?: string;
  isolated?: boolean;
  cold?: boolean;
  oracle?: string;
  script?: string;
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
  taken: number;
};

let server: Server | undefined;

function forced(env: Record<string, string | undefined>): boolean {
  return env.AO_ORACLE_COLD === "1" || env.TEST_ORACLE_COLD === "1";
}

type Python = { file: string; identity: string };

function findPython(path: string | undefined): Python | undefined {
  for (const dir of (path ?? "").split(delimiter)) {
    if (!isAbsolute(dir) || dir.split("/").includes("..")) return undefined;
    const file = join(dir, "python3");
    try {
      accessSync(file, constants.X_OK);
      const found = statSync(file);
      const identity = [realpathSync.native(file), found.dev, found.ino, found.mtimeMs].join(":");
      if (found.isFile()) return { file, identity };
    } catch {
      continue;
    }
  }
  return undefined;
}

function resolveCwd(cwd: string): string | undefined {
  try {
    const real = realpathSync.native(cwd);
    return statSync(real).isDirectory() ? real : undefined;
  } catch {
    return undefined;
  }
}

function isMissing(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

function userSiteAbsent(env: OrchOptions["env"]): boolean {
  if (env.PYTHONNOUSERSITE === "1") return true;
  const { HOME = "" } = env;
  if (!isAbsolute(HOME) || HOME.split("/").includes("..")) return false;
  const home = resolveCwd(HOME);
  if (home === undefined) return false;
  const local = join(home, ".local");
  if (isMissing(local)) return true;
  try {
    if (!lstatSync(local).isDirectory()) return false;
  } catch {
    return false;
  }
  return isMissing(join(local, "lib")) && isMissing(join(local, "local"));
}

function sharedNeedsCold(env: OrchOptions["env"]): boolean {
  const names = Object.keys(env).filter((k) => k.startsWith("PYTHON") && env[k] !== undefined);
  return (
    env.PYTHONDONTWRITEBYTECODE !== "1" ||
    names.some((k) => !SHARED_PYTHON.has(k) || env[k] !== "1") ||
    !userSiteAbsent(env)
  );
}

function exceedsExecLimits(argv: readonly string[], { env, script = orch }: OrchOptions): boolean {
  const pairs = Object.entries(env).flatMap(([k, v]) => (v === undefined ? [] : [`${k}=${v}`]));
  const sizes = [...argv, ...pairs].map((text) => Buffer.byteLength(text) + 1);
  const command = Buffer.byteLength(`python3 -I -B ${script}`) + 1;
  const total = sizes.reduce((sum, size) => sum + size, command);
  return total > MAX_EXEC_TOTAL || sizes.some((size) => size >= MAX_EXEC_TEXT);
}

function envNeedsCold(env: OrchOptions["env"], isolated: boolean): boolean {
  const names = Object.keys(env);
  return (
    forced(env) ||
    Boolean(env.ORCH_BIN) ||
    Boolean(env.AO_PYTHON_CLI) ||
    env._AO_LAUNCHER_PID !== undefined ||
    env.PYTHONCOERCECLOCALE !== undefined ||
    names.some((k) => k === "" || k.includes("=")) ||
    (!isolated && sharedNeedsCold(env))
  );
}

function needsCold(argv: readonly string[], options: OrchOptions): boolean {
  const { env, cwd, input, isolated = true, timeoutMs = 0 } = options;
  const texts = [cwd, ...argv, ...Object.entries(env).flatMap(([k, v]) => [k, v ?? ""])];
  return (
    process.platform !== "linux" ||
    options.cold === true ||
    Boolean(options.oracle) ||
    forcedAtLoad ||
    forced(process.env) ||
    envNeedsCold(env, isolated) ||
    (input !== undefined && input !== "") ||
    argv.some((arg) => COLD_TOKENS.has(arg) || arg.startsWith("--idempotency-key")) ||
    texts.some((text) => text.includes("\0") || !text.isWellFormed()) ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 0 ||
    exceedsExecLimits(argv, options)
  );
}

function killGroup(pid: number): void {
  if (pid > 0) signalGroup(pid, "SIGKILL");
}

export function closeOrchPythonWorker(): void {
  const closing = server;
  server = undefined;
  if (closing === undefined) return;
  killGroup(Atomics.load(closing.flags, 2));
  const pid = Atomics.load(closing.flags, 1);
  if (pid > 0) killGroup(pid);
  else void closing.worker.terminate();
}

process.on("exit", closeOrchPythonWorker);

export function orchPythonWorkerPid(): number | undefined {
  return server === undefined ? undefined : Atomics.load(server.flags, 1) || undefined;
}

function reply(current: Server, timeoutMs: number): string | undefined {
  if (Atomics.wait(current.flags, 0, current.taken, timeoutMs) === "timed-out") return undefined;
  const received = receiveMessageOnPort(current.port) as { message: unknown } | undefined;
  current.taken += 1;
  return typeof received?.message === "string" ? received.message : undefined;
}

function start(
  python: string,
  script: string,
  locale: Record<string, string>,
  key: string,
): Server | undefined {
  const { port1, port2 } = new MessageChannel();
  const state = new SharedArrayBuffer(12);
  const worker = new Worker(THREAD, {
    eval: true,
    execArgv: [],
    workerData: {
      port: port2,
      state,
      python,
      args: ["-I", "-B", "-c", SERVER, script, bridge],
      env: locale,
    },
    transferList: [port2],
  });
  worker.unref();
  const current = { key, worker, port: port1, flags: new Int32Array(state), calls: 0, taken: 0 };
  server = current;
  if (reply(current, GRACE_MS) === "ready") return current;
  closeOrchPythonWorker();
  return undefined;
}

function acquire({ env, script = orch }: OrchOptions): Server | undefined {
  const python = findPython(env.PATH);
  if (python === undefined) return undefined;
  const locale: Record<string, string> = {};
  for (const name of ["LANG", "LC_ALL", "LC_CTYPE"]) {
    const value = env[name];
    if (value !== undefined) locale[name] = value;
  }
  const key = JSON.stringify([python, script, locale]);
  if (server !== undefined) {
    const died = receiveMessageOnPort(server.port) !== undefined;
    if (died || server.key !== key || server.calls >= MAX_CALLS) closeOrchPythonWorker();
  }
  return server ?? start(python.file, script, locale, key);
}

function signalName(number: number): NodeJS.Signals | null {
  const found = Object.entries(system.signals).find(([, value]) => value === number);
  return (found?.[0] as NodeJS.Signals | undefined) ?? null;
}

function currentUmask(): number {
  const found = /^Umask:\s*([0-7]+)$/mu.exec(readFileSync("/proc/self/status", "utf8"));
  return found === null ? 0o022 : Number.parseInt(found[1] ?? "22", 8);
}

type Answer = {
  status: number;
  failure: "ENOBUFS" | "ETIMEDOUT" | null;
  exited: boolean;
  out: string;
  err: string;
};

function failed(code: string, ended: Pick<OrchRun, "status" | "signal" | "stdout" | "stderr">) {
  const error = Object.assign(new Error(`python oracle worker: ${code}`), { code });
  return { ...ended, error, warm: true };
}

function ask(current: Server, argv: readonly string[], options: OrchOptions): OrchRun {
  current.calls += 1;
  const limit = options.timeoutMs ?? 0;
  const request = {
    argv,
    cwd: options.cwd,
    env: options.env,
    umask: currentUmask(),
    timeout: limit === 0 ? null : limit / 1000,
    isolated: options.isolated ?? true,
  };
  current.port.postMessage(`${JSON.stringify(request)}\n`);
  const line = reply(current, limit === 0 ? Infinity : limit + GRACE_MS);
  if (line === undefined) {
    closeOrchPythonWorker();
    return failed("EPROTO", { status: null, signal: "SIGKILL", stdout: "", stderr: "" });
  }
  Atomics.store(current.flags, 2, 0);
  const answer = JSON.parse(line) as Answer;
  const stdout = Buffer.from(answer.out, "base64").toString("utf8");
  const stderr = Buffer.from(answer.err, "base64").toString("utf8");
  const status = answer.status < 0 ? null : answer.status;
  const signal = answer.status < 0 ? signalName(-answer.status) : null;
  if (answer.failure === null) return { status, signal, stdout, stderr, warm: true };
  closeOrchPythonWorker();
  const cut = answer.failure === "ENOBUFS" && !answer.exited;
  const ended = cut ? { status: null, signal: "SIGTERM" as const } : { status, signal };
  return failed(answer.failure, { ...ended, stdout, stderr });
}

function cold(argv: readonly string[], options: OrchOptions): OrchRun {
  const { cwd, env, input, timeoutMs, isolated = true, oracle = "", script = orch } = options;
  const own = [...(isolated ? ["-I", "-B"] : []), script];
  const [file, lead] = oracle === "" ? ["python3", own] : [oracle, []];
  const done = spawnSync(file, [...lead, ...argv], {
    cwd,
    env,
    input,
    encoding: "utf8",
    ...(timeoutMs !== undefined && { timeout: timeoutMs }),
  });
  const { status, signal, stdout, stderr, error } = done;
  return { status, signal, stdout, stderr, ...(error && { error }), warm: false };
}

export function runOrchPython(argv: readonly string[], options: OrchOptions): OrchRun {
  const cwd = needsCold(argv, options) ? undefined : resolveCwd(options.cwd);
  if (cwd === undefined) return cold(argv, options);
  const current = acquire(options);
  return current === undefined ? cold(argv, options) : ask(current, argv, { ...options, cwd });
}
