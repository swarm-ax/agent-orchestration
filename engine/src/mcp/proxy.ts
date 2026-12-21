import { spawn } from "node:child_process";

import { bridge } from "../dispatcher.ts";
import type { Send } from "./tools.ts";

export function pythonSend(timeoutMs: number): Send {
  return (request) =>
    new Promise((resolve, reject) => {
      const child = spawn("python3", ["-I", bridge], { stdio: ["pipe", "pipe", "ignore"] });
      let output = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
      });
      child.stdin.on("error", () => undefined);
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", () => {
        clearTimeout(timer);
        try {
          if (timedOut) throw new Error("timeout");
          resolve(JSON.parse(output));
        } catch (error) {
          reject(error instanceof Error ? error : new Error("invalid reply"));
        }
      });
      child.stdin.end(JSON.stringify(request));
    });
}
