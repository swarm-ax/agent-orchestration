import { preference } from "../../core/assets.ts";
import { openAssets } from "../../host/assets.ts";
import { holdPlanLock } from "../../plan-catalog/lock.ts";
import { parseFlagsWith, type Spec } from "../shared/argv.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { argumentRules } from "./item-meta.ts";
import {
  checkCacheAbsentLocked,
  collectPlanRefs,
  forgeAssetsPath,
  forgeCachePath,
  githubStates,
  planReceipt,
} from "./item-sync-forge.ts";
import { locateNamed, viewPlan, type PlansEnv } from "./plan-file.ts";
import { itemHost, show } from "./read-host.ts";
import { isClosed, itemsLayout } from "./table.ts";

const SPEC: Spec = {
  command: "item",
  valued: {},
  switches: ["--apply", "--receipt"],
  required: [],
};
const FORGE_NOTE = "note: forge reconciliation incomplete (unresolved refs or unavailable access)";

function probeWanted(wanted: Map<string, Set<number>>, batch: number, env: PlansEnv): void {
  if (wanted.size === 0) return;
  if (!checkCacheAbsentLocked(forgeCachePath(env), env))
    deferNow("forge state cache present, locked, or flock unavailable");
  for (const repo of wanted.keys()) {
    const nums = wanted.get(repo);
    const ids: number[] = [];
    if (nums !== undefined) for (const n of nums) ids.push(n);
    for (let i = 0; i < ids.length; i += batch) {
      const hit = githubStates(repo, ids.slice(i, i + batch), env);
      if (hit !== false) deferNow("forge state lookup needs Python");
    }
  }
}

function checkForgeOverrides(env: PlansEnv): void {
  if (forgeAssetsPath(env) === undefined) return;
  const { raw } = openAssets(env);
  if (
    preference(raw, "board.forge_cache_ttl_seconds") !== undefined ||
    preference(raw, "board.forge_timeout_seconds") !== undefined
  )
    deferNow("board forge override is set");
}

/** `orch.py item sync <plan> [--apply] [--receipt]` when forge state lookup yields no entries. */
export function runSync(plan: string, rest: readonly string[], env: PlansEnv): CommandResult {
  const flags = parseFlagsWith(argumentRules(env), SPEC, rest);
  if ((env.env.AO_FORGE_OBSERVER_CACHE ?? "") !== "") deferNow("AO_FORGE_OBSERVER_CACHE is set");
  checkForgeOverrides(env);
  const host = itemHost(env);
  if (host.forgeBatch === undefined) deferNow("board.forge_batch_size is set");
  const path = locateNamed(env, plan) ?? deferNow("item mode");
  const file = viewPlan(path, env.env);
  if (file.span === undefined || isClosed(file))
    return handled(1, ["action: use an open plan with a Current state section"]);
  const layout = itemsLayout(file);
  if (layout !== undefined && (!layout.columns.has("id") || layout.rows.some((r) => !r.wide)))
    deferNow("unsupported Items table");
  const first = collectPlanRefs(file, layout, host.defaultRepo, host.folded, host.forgeBatch);
  probeWanted(first.wanted, host.forgeBatch, env);
  const out: string[] = [];
  let incomplete = first.incomplete;
  if (flags.has("--receipt")) {
    let release: () => void;
    try {
      release = holdPlanLock(path, env.env);
    } catch {
      return deferNow("plan lock is busy, a link, a special file or not private");
    }
    try {
      const current = viewPlan(path, env.env);
      if (isClosed(current)) return show(env, ["action: none; plan closed"]);
      if (
        current.lines.length !== file.lines.length ||
        current.lines.some((l, i) => l !== file.lines[i])
      )
        return show(env, ["action: rerun item sync for plan changes during reconciliation"]);
      const activeLayout = itemsLayout(current);
      const { defaultRepo, folded, forgeBatch } = host;
      const refreshed = collectPlanRefs(current, activeLayout, defaultRepo, folded, forgeBatch);
      incomplete = refreshed.incomplete;
      const line = planReceipt(current, activeLayout, refreshed.active, incomplete);
      if (line === undefined) deferNow("numeric thread ID key order in receipt");
      out.push(line);
    } finally {
      release();
    }
  }
  if (incomplete) out.push(FORGE_NOTE);
  out.push("action: none");
  return show(env, out);
}
