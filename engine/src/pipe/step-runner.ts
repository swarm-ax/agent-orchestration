import { spawnSync } from "node:child_process";
import process from "node:process";

import cli from "../../contracts/cli-v1.json" with { type: "json" };
import { isRpcResponse } from "../contracts.ts";
import { strip } from "../core/yaml.ts";
import { bridgeArgs, lossy, lossyEnvironment } from "../dispatcher.ts";
import { exitStatus } from "../exit-status.ts";
import { pythonRegex } from "../parity/regex.ts";
import { guardedArgs, pythonBlocked as unavailable, pipeAdvice } from "../rpc-keyed-guard.ts";
import { selfEntry } from "../self-entry.ts";
import { nodeRoute } from "../slice-router/rpc-gates.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BUFFER = 1024 * 1024;
const worker = selfEntry();
type RawStepOutput = { exitCode: number; stdout: string; stderr: string };

const MODEL_VIEW_REFUSAL = pythonRegex(
  String.raw`^model views unavailable without Python \([^\n]*\)\naction: unset AO_ALLOW_PYTHON \(or set AO_ALLOW_PYTHON=1\) and rerun orch\.py (?:history|board) --models\n\Z`,
);

function normalizeModelRefusal(output: RawStepOutput, env: NodeJS.ProcessEnv): RawStepOutput {
  if (
    env.AO_ALLOW_PYTHON === "0" &&
    output.exitCode === 1 &&
    output.stderr === "" &&
    MODEL_VIEW_REFUSAL.test(output.stdout)
  )
    return { exitCode: 1, stdout: "", stderr: "error: " + output.stdout };
  return output;
}

function workerOutput(
  child: import("node:child_process").SpawnSyncReturns<string>,
  env: NodeJS.ProcessEnv,
): RawStepOutput {
  try {
    if (child.status !== 0 || !child.stdout.endsWith("\n"))
      throw new Error("Incomplete worker response");
    const reply: unknown = JSON.parse(child.stdout);
    if (
      isRpcResponse(reply) &&
      reply.id === 1 &&
      "error" in reply &&
      reply.error.code === -32602 &&
      typeof reply.error.data === "string"
    )
      return { exitCode: 2, stdout: "", stderr: reply.error.data };
    if (isRpcResponse(reply) && reply.id === 1 && "result" in reply && "stdout" in reply.result)
      return normalizeModelRefusal(
        {
          exitCode: reply.result.status,
          stdout: reply.result.stdout,
          stderr: reply.result.stderr,
        },
        env,
      );
  } catch {
    // A damaged reply can follow a committed write.
  }
  return {
    exitCode: 1,
    stdout: "",
    stderr: child.stderr || "action: check history before retrying the step",
  };
}

function canDispatch(command: string): boolean {
  // RPC drops CLI diagnostics for unknown commands. Decide before dispatch
  // because a worker may commit a write.
  return Object.hasOwn(cli.orch, command);
}

function permitsAssets(command: string, args: readonly string[], env: NodeJS.ProcessEnv): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--") break;
    if (arg !== "--assets" && !arg.startsWith("--assets=")) continue;
    const path = arg === "--assets" ? args[i + 1] : arg.slice("--assets=".length);
    if (command === "snapshot" && path !== undefined && strip(path) === "") continue;
    if (path === undefined || path === "") return false;
    if (nodeRoute(command, args, { ...env, AGENT_ORCHESTRATION_ASSETS: path }, true) === undefined)
      return false;
  }
  return true;
}

function permitsPipe(command: string, args: readonly string[], env: NodeJS.ProcessEnv): boolean {
  // hybrid runs TypeScript first with Python fallback where a step still defers; never refuse it.
  if ((env.FORCE_COLOR ?? "") !== "" && (env.NO_COLOR ?? "") === "") return false;
  if (process.platform === "win32") return false;
  const daemon = env.AO_DAEMON_BACKEND ?? "";
  if (daemon !== "" && daemon !== "ts") return false;
  return nodeRoute(command, args, env, true) !== undefined && permitsAssets(command, args, env);
}

function wantsTs(
  command: string | undefined,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  backend: "python" | "ts",
): boolean {
  return (
    backend === "ts" &&
    command !== undefined &&
    canDispatch(command) &&
    permitsPipe(command, args, env)
  );
}

function pythonBlocked(command: string | undefined, reason: string): RawStepOutput {
  const label = command ?? "pipe";
  return {
    exitCode: 1,
    stdout: "",
    stderr:
      `error: ${reason}\n` +
      `action: AO_ALLOW_PYTHON=0 blocks Python fallback for orch ${label}; unset AO_ALLOW_PYTHON or use a supported TypeScript form\n`,
  };
}

function blockedReason(command: string | undefined, backend: "python" | "ts"): string {
  if (backend === "python") return "python backend requested";
  if (command === undefined || !canDispatch(command))
    return "command is not in the TypeScript CLI contract";
  return "runtime configuration selects Python";
}

function workerResult(
  child: import("node:child_process").SpawnSyncReturns<string>,
  argv: string[],
  command: string | undefined,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  deadline: number,
): RawStepOutput {
  if (child.status !== 0 || child.stdout !== '{"status":"defer"}\n')
    return workerOutput(child, env);
  if (guardedArgs(argv) && unavailable(env))
    return { exitCode: 1, stdout: "", stderr: pipeAdvice + "\n" };
  if (env.AO_ALLOW_PYTHON === "0") return pythonBlocked(command, "step deferred to Python");
  const left = timeoutMs === 0 ? 0 : Math.floor(deadline - performance.now());
  if (timeoutMs !== 0 && left <= 0)
    return { exitCode: 124, stdout: "", stderr: "action: step timed out" };
  return defaultRunner(argv, env, left, "python");
}

function spawnErrorOutput(error: Error, stdout: string, timeoutMs: number): RawStepOutput {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ETIMEDOUT")
    return {
      exitCode: 124,
      stdout,
      stderr: `action: step timed out after ${timeoutMs}ms; clear lock or retry`,
    };
  return { exitCode: 1, stdout: "", stderr: error.message };
}

export function preExecRefusal(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  backend: "python" | "ts" = "ts",
): RawStepOutput | undefined {
  if (argv.some(lossy) || lossyEnvironment())
    return { exitCode: 2, stdout: "", stderr: "action: use UTF-8 arguments without U+FFFD" };
  const [command, ...args] = argv;
  if (guardedArgs(args) && unavailable(env))
    return { exitCode: 1, stdout: "", stderr: pipeAdvice + "\n" };
  if (env.AO_ALLOW_PYTHON === "0" && !wantsTs(command, args, env, backend))
    return pythonBlocked(command, blockedReason(command, backend));
  return undefined;
}

export function defaultRunner(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  backend: "python" | "ts" = "ts",
): RawStepOutput {
  if (argv.some(lossy) || lossyEnvironment())
    return { exitCode: 2, stdout: "", stderr: "action: use UTF-8 arguments without U+FFFD" };
  const [command, ...args] = argv;
  const ts = wantsTs(command, args, env, backend);
  if (!ts && guardedArgs(args) && unavailable(env))
    return { exitCode: 1, stdout: "", stderr: pipeAdvice + "\n" };
  if (!ts && env.AO_ALLOW_PYTHON === "0")
    return pythonBlocked(command, blockedReason(command, backend));
  const params = { command, argv: args };
  const deadline = performance.now() + timeoutMs;
  const child = spawnSync(
    ts ? process.execPath : "python3",
    ts ? [worker, "--rpc-worker", "--pipe"] : [...bridgeArgs("", env), "--cli", ...argv],
    {
      input: ts
        ? "null\t" + JSON.stringify({ jsonrpc: "2.0", id: 1, method: "mutate", params }) + "\n"
        : undefined,
      env,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: DEFAULT_MAX_BUFFER,
    },
  );
  if (child.error) return spawnErrorOutput(child.error, child.stdout, timeoutMs);
  if (ts) return workerResult(child, argv, command, env, timeoutMs, deadline);
  return {
    exitCode: exitStatus(child.status, child.signal),
    stdout: child.stdout,
    stderr: child.stderr,
  };
}
