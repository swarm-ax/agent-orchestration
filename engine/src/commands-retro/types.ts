import { finish, guarded, handled, type CommandResult } from "../commands/shared/result.ts";
import { printable, utf8Io } from "../host/text.ts";

export { deferNow, guarded, handled } from "../commands/shared/result.ts";

/** Inputs the caller resolves once; nothing here reads the process environment. */
export type RetroEnv = {
  cwd: string;
  /** assets.yaml (`$AGENT_ORCHESTRATION_ASSETS` or the per-user default). */
  assetsPath: string;
  /** Process environment; variables that steer git, caches or the engine make every command defer. */
  env?: Readonly<Record<string, string | undefined>>;
};

export type RetroCommandResult = CommandResult;

/** A refusal: the oracle prints one `action:` line and exits 1. */
export const refuse = (action: string): never => finish(handled(1, ["action: " + action]));

/** `result` where Python writes the same bytes; output its encoding changes or refuses defers. */
export const printed = (result: CommandResult, env: RetroEnv["env"] = {}): CommandResult =>
  guarded(() => {
    if (result.status === "defer") return result;
    utf8Io(env);
    printable(result.stdout + result.stderr, env);
    return result;
  });
