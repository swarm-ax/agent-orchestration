import { finish, handled, type CommandResult } from "../commands/shared/result.ts";

export { deferNow, guarded, handled } from "../commands/shared/result.ts";

/** Inputs the caller resolves once; nothing here reads the process environment. */
export type RetroEnv = {
  cwd: string;
  /** assets.yaml (`$AGENT_ORCHESTRATION_ASSETS` or the per-user default). */
  assetsPath: string;
  /** Process environment; variables that steer git, caches or the engine make every command defer. */
  env?: Readonly<Record<string, string | undefined>>;
  skillVersion?: string | undefined;
  /** The leading `--harness`, which printed commands repeat. */
  globalHarness?: string | undefined;
};

/** The words every `orch.py` command starts with (`_orch_command`). */
export const orchWords = ({ globalHarness }: RetroEnv): string[] =>
  globalHarness === undefined || globalHarness === ""
    ? ["orch.py"]
    : ["orch.py", "--harness", globalHarness];

export type RetroCommandResult = CommandResult;

/** A refusal: the oracle prints one `action:` line and exits 1. */
export const refuse = (action: string): never => finish(handled(1, ["action: " + action]));
