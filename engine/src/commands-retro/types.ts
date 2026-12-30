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
};

export type RetroCommandResult = CommandResult;

/** A refusal: the oracle prints one `action:` line and exits 1. */
export function refuse(action: string, error?: string): never {
  return finish(
    handled(1, [...(error === undefined ? [] : ["error: " + error]), "action: " + action]),
  );
}

export function refuseLedger(reason: string): never {
  return refuse("inspect and restore the retro ledger before retrying", reason);
}
