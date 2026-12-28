import { existsSync } from "node:fs";
import { basename } from "node:path";

import { holdPlanLock } from "../../plan-catalog/lock.ts";
import { parseFlagsWith, type Spec } from "../shared/argv.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { argumentRules, findPlanOwner } from "./item-meta.ts";
import {
  collectPlanRefs,
  forgeCachePath,
  githubStates,
  planReceipt,
  touchCacheLock,
} from "./item-sync-forge.ts";
import { locateNamed, viewPlan, type Plan, type PlansEnv } from "./plan-file.ts";
import { itemHost, show } from "./read-host.ts";
import { isClosed, itemsLayout } from "./table.ts";

const SPEC: Spec = {
  command: "item",
  valued: {},
  switches: ["--apply", "--receipt"],
  required: [],
};
const FORGE_NOTE = "note: forge reconciliation incomplete (unresolved refs or unavailable access)";
const THREAD_VARS = ["T3CODE_THREAD_ID", "CODEX_THREAD_ID", "AGENT_ORCHESTRATION_HARNESS"] as const;

function ownerAction(plan: Plan, env: PlansEnv): string {
  if (findPlanOwner(plan) !== undefined) return "none";
  if (THREAD_VARS.some((k) => env.env[k] !== undefined)) deferNow("harness thread env present");
  return `add Owner thread: <owning-thread-id> as the first field under Current state in ${basename(plan.path)}`;
}

function probeWanted(wanted: Map<string, Set<number>>, batch: number, env: PlansEnv): void {
  if (wanted.size === 0) return;
  const cache = forgeCachePath(env);
  if (existsSync(cache)) deferNow("forge state cache present");
  touchCacheLock(cache);
  for (const repo of wanted.keys()) {
    const nums = wanted.get(repo);
    const ids: number[] = [];
    if (nums !== undefined) for (const n of nums) ids.push(n);
    for (let i = 0; i < ids.length; i += batch) {
      if (githubStates(repo, ids.slice(i, i + batch), env))
        deferNow("forge state returned from gh needs Python cache write");
    }
  }
}

/** `orch.py item sync <plan> [--apply] [--receipt]` when forge state lookup yields no entries. */
export function runSync(plan: string, rest: readonly string[], env: PlansEnv): CommandResult {
  const flags = parseFlagsWith(argumentRules(env), SPEC, rest);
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
  let [activePlan, incomplete] = [file, first.incomplete];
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
      activePlan = current;
      const activeLayout = itemsLayout(current);
      const { defaultRepo, folded, forgeBatch } = host;
      const refreshed = collectPlanRefs(current, activeLayout, defaultRepo, folded, forgeBatch);
      incomplete = refreshed.incomplete;
      out.push(planReceipt(activePlan, activeLayout, refreshed.active, incomplete));
    } finally {
      release();
    }
  }
  if (incomplete) out.push(FORGE_NOTE);
  out.push(`action: ${ownerAction(activePlan, env)}`);
  return show(env, out);
}
