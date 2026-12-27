import { spawn } from "node:child_process";

import { bridge } from "../dispatcher.ts";
import { deferred, pythonBridge, unavailable, workerArgs, workerFrame } from "../rpc-backend.ts";
import type { Send } from "./tools.ts";

export function transportSend(timeoutMs: number, env = process.env): Send {
  if (env.AO_ENGINE !== "ts") return pythonSend(timeoutMs);
  return async (request) => {
    const deadline = performance.now() + timeoutMs;
    const reply = await send(timeoutMs, true)(request);
    if (reply !== deferred) return reply === "" ? undefined : (JSON.parse(reply) as unknown);
    if (!pythonBridge()) throw new Error(unavailable);
    const left = deadline - performance.now();
    if (left <= 0) throw new Error("timeout");
    return pythonSend(left)(request);
  };
}

export function pythonSend(timeoutMs: number): Send {
  return async (request) => JSON.parse(await send(timeoutMs, false)(request)) as unknown;
}

function send(timeoutMs: number, ts: boolean): (request: unknown) => Promise<string> {
  return (request) =>
    new Promise((resolve, reject) => {
      const child = spawn(ts ? process.execPath : "python3", ts ? workerArgs : ["-I", bridge], {
        stdio: ["pipe", "pipe", "ignore"],
      });
      let output = "";
      let settled = false;
      const settle = (done: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        done();
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        child.stdout.destroy();
        settle(() => reject(new Error("timeout")));
      }, timeoutMs);
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
      });
      child.stdin.on("error", () => undefined);
      child.once("error", (error) => settle(() => reject(error)));
      child.once("close", (code) =>
        settle(() => {
          if (ts && (code !== 0 || !output.endsWith("\n")))
            reject(new Error("Invalid RPC worker reply"));
          else resolve(ts ? output.slice(0, -1) : output);
        }),
      );
      child.stdin.end(ts ? workerFrame(request) : JSON.stringify(request));
    });
}
