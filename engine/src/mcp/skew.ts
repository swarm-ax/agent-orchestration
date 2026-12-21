import { spawn } from "node:child_process";
import process from "node:process";

import { record } from "../contracts.ts";

export type Handler = (line: string) => Promise<string | undefined>;

export const listChanged = JSON.stringify({
  jsonrpc: "2.0",
  method: "notifications/tools/list_changed",
});

function head(line: string): { id: string | number | null; method: string } {
  try {
    const message: unknown = JSON.parse(line);
    if (!record(message)) return { id: null, method: "" };
    const { id, method } = message;
    return {
      id: typeof id === "string" || typeof id === "number" ? id : null,
      method: typeof method === "string" ? method : "",
    };
  } catch {
    return { id: null, method: "" };
  }
}

export function freshHandler(
  timeoutMs: number,
  argv: string[] = [...process.execArgv, ...process.argv.slice(1)],
): Handler {
  return (line) =>
    new Promise((resolve) => {
      const { id } = head(line);
      const child = spawn(process.execPath, argv, {
        stdio: ["pipe", "pipe", "ignore"],
        env: process.env,
      });
      let output = "";
      let settled = false;
      const settle = (reply: string | undefined): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(reply);
      };
      const lost = (): string | undefined =>
        id === null
          ? undefined
          : JSON.stringify({
              jsonrpc: "2.0",
              id,
              error: {
                code: -32603,
                message: "action: the skill was updated and the fresh server did not answer; retry",
              },
            });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        child.stdout.destroy();
        settle(lost());
      }, timeoutMs);
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
      });
      child.stdin.on("error", () => undefined);
      child.once("error", () => settle(lost()));
      child.once("close", () => settle(output.trim() === "" ? lost() : output.trim()));
      child.stdin.end(line + "\n");
    });
}

export function guardSkew(
  handle: Handler,
  current: () => string,
  started: string,
  fresh: Handler,
): Handler {
  let legacy = false;
  let announced = false;
  return async (line) => {
    const { method } = head(line);
    legacy ||= method === "initialize";
    if (current() === started) return handle(line);
    const reply = await fresh(line);
    if (!legacy || announced || !method.startsWith("tools/")) return reply;
    announced = true;
    return reply === undefined ? listChanged : `${listChanged}\n${reply}`;
  };
}
