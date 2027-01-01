import { spawn } from "node:child_process";
import process from "node:process";

import { bridgeArgs } from "../bridge-script.ts";
import { PYTHON_UNAVAILABLE } from "../daemon-path.ts";
import { permitsRequest, requestEngineError } from "../rpc-backend.ts";
import { guardedRequest, pythonBlocked, rpcAdvice } from "../rpc-keyed-guard.ts";
import { selfEntry } from "../self-entry.ts";
import { ToolInputError } from "./ops.ts";
import type { Send } from "./tools.ts";

const worker = selfEntry();
const deferred = '{"status":"defer"}\n';

export function canForwardToDaemon(request: unknown, env: NodeJS.ProcessEnv): boolean {
  // The daemon can still defer to Python. Keep restricted calls in the guarded proxy.
  if (guardedRequest(request) && pythonBlocked(env)) return false;
  return env.AO_ALLOW_PYTHON !== "0" && requestEngineError(request, env) === undefined;
}

function remaining(deadline: number): number {
  const left = deadline - performance.now();
  if (left <= 0) throw new Error("timeout");
  return left;
}

function runChild(
  deadline: number,
  env: NodeJS.ProcessEnv,
  ts: boolean,
  python = "python3",
): (request: unknown) => Promise<{ code: number | null; output: string }> {
  return (request) =>
    new Promise((resolve, reject) => {
      if (deadline - performance.now() <= 0) {
        reject(new Error("timeout"));
        return;
      }
      const child = spawn(
        ts ? process.execPath : python,
        ts ? [worker, "--rpc-worker"] : bridgeArgs("", env),
        { stdio: ["pipe", "pipe", "ignore"], env },
      );
      let output = "";
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const settle = (done: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        done();
      };
      child.stdin.on("error", () => undefined);
      child.once("error", (error) => settle(() => reject(error)));
      const budget = deadline - performance.now();
      if (budget <= 0) {
        child.kill("SIGKILL");
        child.stdout.destroy();
        settle(() => reject(new Error("timeout")));
        return;
      }
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        child.stdout.destroy();
        settle(() => reject(new Error("timeout")));
      }, budget);
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
      });
      child.once("close", (code) =>
        settle(() => {
          if (deadline - performance.now() <= 0) reject(new Error("timeout"));
          else resolve({ code, output });
        }),
      );
      child.stdin.end(ts ? "null\t" + JSON.stringify(request) + "\n" : JSON.stringify(request));
    });
}

function pythonSend(
  deadline: number,
  env: NodeJS.ProcessEnv,
  python: () => string | undefined,
): Send {
  return async (request) => {
    const path = env.AO_ALLOW_PYTHON === "0" ? undefined : python();
    if (
      guardedRequest(request) &&
      (path === undefined || (path === "python3" && pythonBlocked(env)))
    )
      return { jsonrpc: "2.0", id: 1, error: { code: -32000, message: rpcAdvice } };
    if (env.AO_ALLOW_PYTHON === "0")
      throw new ToolInputError(
        "This call requires Python; action: use a TypeScript-supported command or unset AO_ALLOW_PYTHON",
      );
    if (path === undefined)
      return { jsonrpc: "2.0", id: 1, error: { code: -32000, message: PYTHON_UNAVAILABLE } };
    const { output } = await runChild(deadline, env, false, path)(request);
    remaining(deadline);
    return JSON.parse(output) as unknown;
  };
}

/** A daemon passes the `python` it recorded at startup; other callers look it up on their PATH. */
export function transportSend(
  timeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
  python: () => string | undefined = () => "python3",
): Send {
  return async (request) => {
    const deadline = performance.now() + timeoutMs;
    const error = requestEngineError(request, env);
    if (error !== undefined) throw new ToolInputError(error);
    remaining(deadline);
    if (!permitsRequest(request, env)) return pythonSend(deadline, env, python)(request);
    const { code, output } = await runChild(deadline, env, true)(request);
    if (code === 0 && output === deferred) return pythonSend(deadline, env, python)(request);
    if (code !== 0 || !output.endsWith("\n")) throw new Error("Invalid RPC worker reply");
    remaining(deadline);
    return JSON.parse(output) as unknown;
  };
}
