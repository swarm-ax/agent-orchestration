import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync } from "node:fs";
import process from "node:process";
import { createInterface } from "node:readline";

import { record } from "../../src/contracts.ts";
import type { Call } from "./normalize.ts";
import { childEnv, readConfig } from "./sandbox.ts";

// Every `tools/call` request in one JSON-RPC line (a message or a batch) as a trial call.
export function recordedCalls(line: string): Call[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [];
  }
  const calls: Call[] = [];
  for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
    if (!record(message) || message.method !== "tools/call" || !record(message.params)) continue;
    const { name, arguments: args } = message.params;
    if (typeof name === "string")
      calls.push({ kind: "mcp", tool: name, arguments: record(args) ? args : {} });
  }
  return calls;
}

// Client lines reach the real `orch mcp` only after they are logged; its replies go straight to
// the client on the inherited stdout.
export async function runProxy(configPath: string): Promise<number> {
  const config = readConfig(configPath);
  const [program = "", ...args] = config.server;
  const child = spawn(program, args, {
    stdio: ["pipe", "inherit", "inherit"],
    env: childEnv(process.env, config.env),
    cwd: config.cwd,
  });
  child.stdin.on("error", () => undefined);
  const stop = () => child.kill("SIGTERM");
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  lines.on("line", (line) => {
    for (const call of recordedCalls(line)) appendFileSync(config.log, JSON.stringify(call) + "\n");
    child.stdin.write(line + "\n");
  });
  lines.on("close", () => child.stdin.end());
  const [code] = (await once(child, "exit")) as [number | null];
  // The server is gone: stop reading, or an open client stdin would keep this process alive.
  lines.close();
  process.stdin.destroy();
  return code ?? 1;
}

if (import.meta.main) process.exitCode = await runProxy(process.argv[2] ?? "");
