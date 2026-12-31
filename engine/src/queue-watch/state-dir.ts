import { isAbsolute, join } from "node:path";

export type Env = Readonly<Record<string, string | undefined>>;

export function stateDir(env: Env): string | undefined {
  const xdg = env["XDG_STATE_HOME"] ?? "";
  const home = env["HOME"] ?? "";
  const state = isAbsolute(xdg) ? xdg : isAbsolute(home) ? join(home, ".local", "state") : "";
  return state === "" ? undefined : join(state, "agent-orchestration", "queue-watch");
}
