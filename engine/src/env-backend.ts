import process from "node:process";

export type Backend = "python" | "ts";
const open = (value = ""): boolean => value === "" || value === "ts";

/** The daemon, MCP, pipe and `--rpc` run on TypeScript unless a variable names another engine. */
export function envBackend(env: NodeJS.ProcessEnv): Backend {
  return process.platform !== "win32" && open(env.AO_ENGINE) && open(env.AO_DAEMON_BACKEND)
    ? "ts"
    : "python";
}
