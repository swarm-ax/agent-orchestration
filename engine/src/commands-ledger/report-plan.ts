import { createHash } from "node:crypto";

import { planSnapshot } from "../commands/board/sandbox.ts";
import { locateItem } from "../commands/plans/plan-file.ts";
import { planOf } from "../commands/plans/plan-text.ts";
import { validPrefixes } from "../commands/plans/state-prefixes.ts";
import { itemsLayout, OWNER, stateKind } from "../commands/plans/table.ts";
import { resolveRewrites } from "../commands/shared/blank-path.ts";
import { preference, preferenceInt } from "../core/assets.ts";
import { opaqueText, printable } from "../host/text.ts";
import { pauseView } from "../plan-catalog/pauses.ts";
import { defaultStatePrefixes, fold } from "../plan-catalog/states.ts";
import { shellQuote } from "../supervision/text.ts";
import { systemOffset } from "./report-clock.ts";
import type { ReportContext } from "./report-host.ts";
import { deferNow, refuse, type LedgerEnv } from "./types.ts";

export type PlanRefresh = { hint: string; key: string };

type PlanInputs = LedgerEnv & { env: NonNullable<LedgerEnv["env"]> };

function nudgeDay(zone: unknown, when: number, caller: PlanInputs["env"]): string {
  if (typeof zone !== "string" || zone === "UTC") return new Date(when).toISOString().slice(0, 10);
  const at = new Date(when);
  const offset = systemOffset(zone === "local" ? caller : { TZ: zone }, at);
  if (offset === undefined) deferNow("board.nudge_timezone needs Python");
  return new Date(when + offset * 1000).toISOString().slice(0, 10);
}

/** Read a report's plan before touching the ledger. A refresh is advice and never edits the plan. */
export function reportPlan(
  env: PlanInputs,
  ctx: ReportContext,
  name: string,
  options: { kind: string; when: number; fixedClock: boolean; kept: string },
): PlanRefresh | undefined {
  const { kind, when, fixedClock, kept } = options;
  if (kind !== "update") refuse("use --plan with a reporting update");
  if (resolveRewrites(name)) deferNow("reporting plan path needs Python");
  const path =
    locateItem({ ...env, home: env.env.HOME ?? "", repoRoot: env.cwd }, name) ??
    refuse("restore access to the reporting plan");
  const { bytes, mtime } = planSnapshot(path, 4 * 1024 * 1024);
  const text = printable(opaqueText(bytes, "plan"), env.env);
  const plan = planOf(text);
  if (plan.span === undefined) refuse("use a reporting plan with a Current state section");
  if (ctx.boardPolicy || preference(ctx.assets, "board.reconcile") === true)
    deferNow("reporting plan Board policy or reconciliation needs Python");
  const { keys } = pauseView(text);
  if (keys.includes("plan")) return undefined;
  if (keys.length !== 0) deferNow("reporting plan has scoped pauses");
  const configured = preference(ctx.assets, "board.state_prefixes");
  const valid = validPrefixes(configured);
  if (configured !== undefined && valid === undefined)
    deferNow("board.state_prefixes needs Python");
  const prefixes = fold(valid ?? defaultStatePrefixes);
  const rows = itemsLayout(plan)?.rows ?? [];
  const active =
    rows.length === 0 ||
    rows.some(
      (row) =>
        (row.wide && OWNER.exec(row.owner)?.[2] !== undefined) ||
        stateKind(row.state, prefixes) !== "done",
    );
  if (!active) return undefined;
  const cutoff = (mtime + preferenceInt(ctx.assets, "board.stale_hours", 1, 24) * 3600) * 1000;
  // The wall clock is only sampled to milliseconds by JS. Near a boundary leave it to the oracle.
  if (!fixedClock && Math.abs(when - cutoff) < 1 && when !== cutoff)
    deferNow("reporting plan age is on the stale boundary");
  if (when < cutoff) return undefined;
  const day = nudgeDay(preference(ctx.assets, "board.nudge_timezone"), when, env.env);
  const hash = createHash("sha256").update(path).digest("hex").slice(0, 16);
  return {
    key: `${hash}:${day}`,
    hint:
      "record the current state: fill <item-id> and <current-state>, then run " +
      `orch.py item ${shellQuote(path)} '<item-id>' --state '<current-state>'${kept}`,
  };
}
