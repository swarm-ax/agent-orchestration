import { planSnapshot } from "../commands/board/sandbox.ts";
import { locateItem } from "../commands/plans/plan-file.ts";
import { planOf } from "../commands/plans/plan-text.ts";
import { validPrefixes } from "../commands/plans/state-prefixes.ts";
import { resolveRewrites } from "../commands/shared/blank-path.ts";
import { opaqueText, printable } from "../host/text.ts";
import { defaultStatePrefixes, fold, type StatePrefixes } from "../plan-catalog/states.ts";
import { deferNow, refuse, type LedgerEnv } from "./types.ts";

export type PlanInputs = LedgerEnv & { env: NonNullable<LedgerEnv["env"]> };

/** Fold configured `board.state_prefixes`, deferring on malformed overrides. */
export function resolvePlanPrefixes(
  configured: Parameters<typeof validPrefixes>[0],
): StatePrefixes {
  const valid = validPrefixes(configured);
  if (configured !== undefined && valid === undefined)
    deferNow("board.state_prefixes needs Python");
  return fold(valid ?? defaultStatePrefixes);
}

/** Bind a report to the same file or slug as the plan commands before taking any ledger lock. */
export function readReportingPlan(
  env: PlanInputs,
  name: string,
): { path: string; mtime: number; text: string; plan: ReturnType<typeof planOf> } {
  if (resolveRewrites(name)) deferNow("reporting plan path needs Python");
  const path =
    locateItem({ ...env, home: env.env.HOME ?? "", repoRoot: env.cwd }, name) ??
    refuse("restore access to the reporting plan");
  const { bytes, mtime } = planSnapshot(path, 4 * 1024 * 1024);
  const text = printable(opaqueText(bytes, "plan"), env.env);
  const plan = planOf(text);
  if (plan.span === undefined) refuse("use a reporting plan with a Current state section");
  return { path, mtime, text, plan };
}
