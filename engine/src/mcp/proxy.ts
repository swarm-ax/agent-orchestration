import { spawn } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { record } from "../contracts.ts";
import { bridge } from "../dispatcher.ts";
import { routeCommand } from "../slice-router/router.ts";
import { optedIn, readFile } from "../slice-router/wire-assets.ts";
import type { Send } from "./tools.ts";

const worker = fileURLToPath(new URL("../cli.ts", import.meta.url));
const deferred = '{"status":"defer"}\n';

function allowsNode(command: string, argv: readonly string[], env: NodeJS.ProcessEnv): boolean {
  const loaded = optedIn(argv, env, readFile, {});
  if (loaded === undefined) return false;
  return (
    routeCommand(command, {
      assets: loaded.assets,
      env,
      nativeAvailable: false,
      nodeAvailable: true,
    }).runtime === "node"
  );
}

function requestCommand(request: unknown): { command: string; argv: string[] } | undefined {
  if (!record(request) || (request.method !== "query" && request.method !== "mutate"))
    return undefined;
  if (!record(request.params)) return undefined;
  const { command, argv = [] } = request.params;
  if (
    typeof command !== "string" ||
    !Array.isArray(argv) ||
    !argv.every((arg: unknown): arg is string => typeof arg === "string")
  )
    return undefined;
  return { command, argv };
}

function eligible(request: unknown, env: NodeJS.ProcessEnv): boolean {
  if ((env.FORCE_COLOR ?? "") !== "" && (env.NO_COLOR ?? "") === "") return false;
  const parsed = requestCommand(request);
  if (parsed === undefined) return false;
  const { command, argv } = parsed;
  if (!allowsNode(command, argv, env)) return false;
  for (const [i, arg] of argv.entries()) {
    if (arg === "--") break;
    if (arg !== "--assets" && !arg.startsWith("--assets=")) continue;
    const path = arg === "--assets" ? argv[i + 1] : arg.slice("--assets=".length);
    if (
      path === undefined ||
      path === "" ||
      !allowsNode(command, argv, { ...env, AGENT_ORCHESTRATION_ASSETS: path })
    )
      return false;
  }
  return true;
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
): (request: unknown) => Promise<{ code: number | null; output: string }> {
  return (request) =>
    new Promise((resolve, reject) => {
      if (deadline - performance.now() <= 0) {
        reject(new Error("timeout"));
        return;
      }
      const child = spawn(
        ts ? process.execPath : "python3",
        ts ? [worker, "--rpc-worker"] : ["-I", bridge],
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

function pythonSend(deadline: number, env: NodeJS.ProcessEnv): Send {
  return async (request) => {
    const { output } = await runChild(deadline, env, false)(request);
    remaining(deadline);
    return JSON.parse(output) as unknown;
  };
}

export function transportSend(timeoutMs: number, env: NodeJS.ProcessEnv = process.env): Send {
  const ts = process.platform !== "win32" && env.AO_ENGINE === "ts";
  return async (request) => {
    const deadline = performance.now() + timeoutMs;
    remaining(deadline);
    if (!ts || !eligible(request, env)) return pythonSend(deadline, env)(request);
    const { code, output } = await runChild(deadline, env, true)(request);
    if (code === 0 && output === deferred) return pythonSend(deadline, env)(request);
    if (code !== 0 || !output.endsWith("\n")) throw new Error("Invalid RPC worker reply");
    remaining(deadline);
    return JSON.parse(output) as unknown;
  };
}
