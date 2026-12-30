import { deferNow, finish, handled, type CommandResult } from "../commands/shared/result.ts";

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

const MAX_INT32 = 2 ** 31 - 1;

/**
 * Guard a positive integer YAML preference against float-to-int folding (e.g. `15.0` -> `15`) and
 * apply Python's `2**31 - 1` upper bound, falling back to `fallback` when out of range.
 */
export function positiveIntPref(
  source: string | undefined,
  key: string,
  value: unknown,
  fallback: number,
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MAX_INT32)
    return fallback;
  if (value === fallback) return fallback;
  if (
    source === undefined ||
    source.split(key).length !== 2 ||
    !source.split("\n").some((line) => line.trim() === `${key}: ${value}`)
  )
    deferNow(`${key} needs Python`);
  return value;
}
