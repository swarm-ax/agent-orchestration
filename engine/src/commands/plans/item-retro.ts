// The advisory a row's done transition adds once the plan is written (`_item_retro_advisory` and
// `retro_advisory(..., "advise_on_item_done")` in orch_item.py and orch_retro.py): whether the retro
// rows of the ledger beside the assets, read once by the shared reader, make a retro due for the
// plan's repository. Whatever Python may read or print otherwise defers, before the plan is written.
import { preference } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { ledgerBeside } from "../ledger/common.ts";
import { logAssets } from "../ledger/log-assets.ts";
import { itemRepo, repoOf } from "../ledger/log-repo.ts";
import { configWith, retroOptionsAt } from "../retro/start-config.ts";
import { dueRows, gapStart, liveStart, routesOf, stateOf } from "../retro/start-state.ts";
import { deferNow } from "../shared/result.ts";
import { planRepo } from "./plan-fields.ts";
import type { Plan, PlansEnv } from "./plan-file.ts";

const SEVERITIES = ["P0", "P1", "P2", "P3"];
/** A repository name `shlex.join` leaves bare and `_valid_reminder` finds no path in. */
const PLAIN = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\Z`);
/** What `_valid_reminder` takes for a secret: Python then prints that the reminder is unavailable. */
const SECRET = pythonRegex(
  String.raw`\b(?:(?:token|secret|password)\s*[=:]|(?:gh[pousr]_|github_pat_|sk-|AKIA)\w{8,})`,
  "i",
);

/**
 * The advisory for a row of a plan whose `_plan_repo` is `named` turning done at `now`, or
 * `undefined` when Python prints none. Without `named` the repository is the checkout's, else the
 * working folder's (`_log_repo`), and a folder that names none gets no advisory (`retro_advisory`).
 */
function retroAdvisory(env: PlansEnv, named: string | undefined, now: number): string | undefined {
  const assets = logAssets(env.cwd, env.assetsPath, env.env, true);
  const given = named ?? "";
  const repo = given === "" ? itemRepo(env, assets.repoKey) : repoOf(given, env, assets.repoKey);
  if (repo === undefined) return undefined;
  const project = retroOptionsAt(env.repoRoot);
  const config = configWith(assets, () => project);
  const own = project.get("advise_on_item_done");
  const set = preference(assets.assets, "retro.advise_on_item_done");
  const enabled = typeof own === "boolean" ? own : typeof set === "boolean" ? set : true;
  if (!enabled) return undefined;
  const state = stateOf(ledgerBeside(assets, false).real, repo, routesOf(assets));
  if (liveStart(state, now) !== undefined) return undefined;
  const due = dueRows(state, now, config, new Set());
  if (due === undefined || gapStart(state, due, now, config.gap) !== undefined) return undefined;
  const counts: string[] = [];
  for (const level of SEVERITIES) {
    const found = due.rows.filter((row) => row.severity === level).length;
    if (found > 0) counts.push(`${found} ${level}`);
  }
  const tail = counts.length > 0 ? `, ${counts.join(", ")}` : "";
  const line = `retro due for ${repo} (${due.rows.length} new friction row(s)${tail}); run orch.py retro-check --repo ${repo}`;
  return PLAIN.test(repo) && !SECRET.test(line) ? line : deferNow("retro reminder needs Python");
}

/**
 * The advisory of a done transition at `stamp`, by plan. One call reads the ledger once: the locked
 * attempt reuses the unlocked one's answer while the plan names the same repository. The stamp has
 * no fraction, which no comparison sees, since the rows it is compared with are whole seconds.
 */
export function retroAdvisor(
  env: PlansEnv,
  fallback: string | undefined,
  stamp: string,
): (plan: Plan) => string | undefined {
  const advised = new Map<string, string | undefined>();
  return (plan) => {
    const named = planRepo(plan, fallback);
    const key = named ?? "";
    if (!advised.has(key)) advised.set(key, retroAdvisory(env, named, Date.parse(stamp)));
    return advised.get(key);
  };
}
