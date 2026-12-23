import { pyStrip } from "../commands-plans/types.ts";
import type { HostInput } from "./types.ts";

/** `detect_harness` without `--harness`: the override, else the harness whose thread variable is set. */
export function openThread({ env }: HostInput): { harness: string | undefined } {
  const set = (name: string): string | undefined => {
    const value = pyStrip(env[name] ?? "");
    return value === "" ? undefined : value;
  };
  const harness =
    set("AGENT_ORCHESTRATION_HARNESS") ??
    (set("T3CODE_THREAD_ID") === undefined ? undefined : "t3") ??
    (set("CODEX_THREAD_ID") === undefined ? undefined : "codex");
  return { harness };
}
