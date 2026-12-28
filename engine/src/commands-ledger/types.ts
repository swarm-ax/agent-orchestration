import { finish, handled, type CommandResult } from "../commands/shared/result.ts";

export { deferNow, guarded, handled } from "../commands/shared/result.ts";

/** Inputs the caller resolves once; nothing here reads the process environment. */
export type LedgerEnv = {
  cwd: string;
  /** assets.yaml (`$AGENT_ORCHESTRATION_ASSETS` or the per-user default). */
  assetsPath: string;
  /** The caller's environment. A handler that must run Git defers without it. */
  env?: Readonly<Record<string, string | undefined>>;
  /** `metadata.version` of the installed SKILL.md, when appending a ledger row. */
  skillVersion?: string;
};

export type LedgerCommandResult = CommandResult;

/** A refusal: the oracle prints the problem (optional) and an `action:` line, then exits 1. */
export const refuse = (action: string, ...errors: string[]): never =>
  finish(handled(1, [...errors, "action: " + action]));
