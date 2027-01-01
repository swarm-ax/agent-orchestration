import { createHash } from "node:crypto";

import { itemsLayout, OWNER, stateKind } from "../commands/plans/table.ts";
import { preference, preferenceInt } from "../core/assets.ts";
import { pauseView } from "../plan-catalog/pauses.ts";
import { systemOffset } from "./report-clock.ts";
import type { ReportContext } from "./report-host.ts";
import { readReportingPlan, resolvePlanPrefixes, type PlanInputs } from "./report-plan-file.ts";
import { resolveReportItemAction } from "./report-plan-item.ts";
import { deferNow, refuse } from "./types.ts";

export type PlanRefresh = { path: string; key: string } | { action: string; key: undefined };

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
  options: {
    kind: string;
    when: number;
    fixedClock: boolean;
    item?: string | undefined;
    state?: string | undefined;
    checkout?: string | undefined;
  },
): PlanRefresh | undefined {
  const { kind, when, fixedClock, item, state, checkout } = options;
  if (kind !== "update") refuse("use --plan with a reporting update");
  const { path, mtime, text, plan } = readReportingPlan(env, name);
  if (ctx.boardPolicy || preference(ctx.assets, "board.reconcile") === true)
    deferNow("reporting plan Board policy or reconciliation needs Python");
  const layout = itemsLayout(plan, true);
  let prefixes: ReturnType<typeof resolvePlanPrefixes> | undefined;
  const readPrefixes = () =>
    (prefixes ??= resolvePlanPrefixes(preference(ctx.assets, "board.state_prefixes")));
  if (item !== undefined && state !== undefined) {
    const action = resolveReportItemAction(
      env,
      path,
      layout,
      readPrefixes(),
      item,
      state,
      checkout,
    );
    if (action !== undefined) return { action, key: undefined };
  }
  const { keys } = pauseView(text);
  if (keys.includes("plan")) return undefined;
  if (keys.length !== 0) deferNow("reporting plan has scoped pauses");
  const activePrefixes = readPrefixes();
  const rows = layout?.rows ?? [];
  const active =
    rows.length === 0 ||
    rows.some(
      (row) =>
        (row.wide && OWNER.exec(row.owner)?.[2] !== undefined) ||
        stateKind(row.state, activePrefixes) !== "done",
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
    path,
  };
}
