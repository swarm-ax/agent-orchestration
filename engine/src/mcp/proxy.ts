import { spawn } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { bridge } from "../dispatcher.ts";
import { permitsRequest } from "../rpc-backend.ts";
import type { Send } from "./tools.ts";

const worker = fileURLToPath(new URL("../cli.ts", import.meta.url));
const deferred = '{"status":"defer"}\n';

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
  return async (request) => {
    const deadline = performance.now() + timeoutMs;
    remaining(deadline);
    if (!permitsRequest(request, env)) return pythonSend(deadline, env)(request);
    const { code, output } = await runChild(deadline, env, true)(request);
    if (code === 0 && output === deferred) return pythonSend(deadline, env)(request);
    if (code !== 0 || !output.endsWith("\n")) throw new Error("Invalid RPC worker reply");
    remaining(deadline);
    return JSON.parse(output) as unknown;
  };
}
