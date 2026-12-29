// Quality-ledger writer for `board --nudge` (`orch_usage_commands.py`: `_quality_claim_ledger` +
// `_append_quality_claims`). Reuses `tick-quality.ts` storage/lock/host-id validation so every
// defer runs before `.board-nudges.json` is locked or written; once claim state is persisted,
// ledger failures degrade to `QUALITY_CLAIM_WARNING` without deferring.
import { dirname, join, resolve } from "node:path";

import { preference } from "../../core/assets.ts";
import { openAssets } from "../../host/assets.ts";
import { openPolicy } from "../../host/policy.ts";
import { parsePolicyLedgerMap } from "../assets/failure-config.ts";
import { appendBestEffort } from "../ledger/store.ts";
import { checkoutRoot } from "../selection/io.ts";
import { NUDGE_STATE, type NudgeQualityLedger } from "./nudge.ts";
import type { BoardEnv } from "./sandbox.ts";
import { formatQualityLines, prepareQualityClaims, QUALITY_CLAIM_WARNING } from "./tick-quality.ts";

export type { NudgeQualityLedger } from "./nudge.ts";

/** Matches `_usage_project_policy` + `Ledger.usage_enabled is not False`. */
function allowsNudgeQualityClaims(env: BoardEnv): boolean {
  const vars = env.env ?? process.env;
  const root = checkoutRoot(env.cwd, vars);
  const policy = openPolicy(root);
  if (policy.invalidFields.has("Ledger")) return false;
  const rawLedger = policy.fields.get("Ledger");
  if (rawLedger === undefined) return true;
  try {
    JSON.parse(rawLedger);
  } catch {
    return false;
  }
  const ledger = parsePolicyLedgerMap(rawLedger);
  return ledger !== undefined && ledger.usage_enabled !== false;
}

/**
 * Prepare the best-effort `board-nudge` quality ledger when `ledger.usage_enabled` is true and
 * repository policy allows it. Returns `undefined` when quality telemetry is disabled.
 */
export function prepareNudgeQualityLedger(
  env: BoardEnv,
  pdir: string,
): NudgeQualityLedger | undefined {
  const vars = env.env ?? process.env;
  const assets = openAssets({ cwd: env.cwd, assetsPath: env.assetsPath, env: vars });
  if (preference(assets.raw, "ledger.usage_enabled") !== true) return undefined;
  if (!allowsNudgeQualityClaims(env)) return undefined;
  const dir = dirname(resolve(env.cwd, env.assetsPath));
  const plan = prepareQualityClaims(
    env,
    {
      assets,
      dir,
      quality: true,
      flagFast: true,
      children: () => ({ lines: [], action: null }),
    },
    join(pdir, NUDGE_STATE),
  );
  return {
    namespace: plan.namespace,
    append: (rows) => {
      if (rows.length === 0) return undefined;
      if (plan.kind === "unwritable") return QUALITY_CLAIM_WARNING;
      const ok = appendBestEffort(
        plan.real,
        () =>
          formatQualityLines(
            rows.map((row): Record<string, string> => ({
              event: row.event,
              ts: row.ts,
              thread_key: row.thread_key,
              claim: row.claim,
              reason: row.reason,
            })),
            plan.hostId.ensure(),
            plan.version,
          ),
        plan.limit,
      );
      return ok ? undefined : QUALITY_CLAIM_WARNING;
    },
  };
}
