// Where the queue watch keeps its state. Apart from the store, which needs SQLite, so that a caller
// can tell that the service was never here without loading it.
import { isAbsolute, join } from "node:path";

export type Env = Readonly<Record<string, string | undefined>>;

export function stateDir(env: Env): string | undefined {
  const xdg = env["XDG_STATE_HOME"] ?? "";
  const home = env["HOME"] ?? "";
  const state = isAbsolute(xdg) ? xdg : isAbsolute(home) ? join(home, ".local", "state") : "";
  return state === "" ? undefined : join(state, "agent-orchestration", "queue-watch");
}

/** Exists while an installed service is meant to run: its installer creates it, removal deletes it. */
export const enabledPath = (dir: string): string => join(dir, "enabled");
