import { spawn } from "node:child_process";

import { bridge } from "../dispatcher.ts";
import type { Send } from "./tools.ts";

export function pythonSend(timeoutMs: number): Send {
  return (request) =>
    new Promise((resolve, reject) => {
      const child = spawn("python3", ["-I", bridge], { stdio: ["pipe", "pipe", "ignore"] });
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
      child.once("close", () =>
        settle(() => {
          try {
            resolve(JSON.parse(output));
          } catch (error) {
            reject(error instanceof Error ? error : new Error("invalid reply"));
          }
        }),
      );
      child.stdin.end(JSON.stringify(request));
    });
}
