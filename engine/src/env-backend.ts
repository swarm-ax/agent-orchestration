import process from "node:process";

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
