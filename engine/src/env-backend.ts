import process from "node:process";

import { record } from "./contracts.ts";

export type Backend = "python" | "ts";
/** The daemon, MCP, pipe and `--rpc` run on TypeScript unless a variable names another engine. */
export function envBackend(env: NodeJS.ProcessEnv): Backend {
  const { AO_ENGINE: engine = "", AO_DAEMON_BACKEND: daemon = "" } = env;
  return process.platform !== "win32" &&
    (engine === "" || engine === "ts" || engine === "hybrid") &&
    (daemon === "" || daemon === "ts")
    ? "ts"
    : "python";
}

/** `AO_ALLOW_PYTHON=0` in this process or in a request's context keeps every route off Python. */
export function vetoesPython(context: unknown): boolean {
  if (process.env.AO_ALLOW_PYTHON === "0") return true;
  return record(context) && record(context.env) && context.env.AO_ALLOW_PYTHON === "0";
}
