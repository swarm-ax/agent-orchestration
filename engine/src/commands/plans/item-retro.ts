// The advisory a row's done transition adds once the plan is written (`_item_retro_advisory` and
// `retro_advisory(..., "advise_on_item_done")` in orch_item.py and orch_retro.py): whether the retro
// rows of the ledger beside the assets, read once by the shared reader, make a retro due for the
// plan's repository. Whatever Python may read or print otherwise defers, before the plan is written.
import { pythonRegex } from "../../parity/regex.ts";
import { ledgerBeside } from "../ledger/common.ts";
import { logAssets } from "../ledger/log-assets.ts";
import { itemRepo, repoOf } from "../ledger/log-repo.ts";
import { retroDue } from "../retro/advisory.ts";
import { retroOptionsAt } from "../retro/start-config.ts";
import { stateOf } from "../retro/start-state.ts";
import { deferNow } from "../shared/result.ts";
import { planRepo } from "./plan-fields.ts";
import type { Plan, PlansEnv } from "./plan-file.ts";

type RepoTarget = { readonly dir: string; readonly root: string };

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
function retroAdvisory(
  env: PlansEnv,
  named: string | undefined,
  now: number,
  target?: RepoTarget,
): string | undefined {
  const assets = logAssets(env.cwd, env.assetsPath, env.env, true);
  const given = named ?? "";
  const where = target === undefined ? env : { cwd: target.dir, env: env.env };
  const repo =
    given === "" ? itemRepo(where, assets.aliases) : repoOf(given, where, assets.aliases);
  if (repo === undefined) return undefined;
  const due = retroDue({
    repo,
    option: "advise_on_item_done",
    assets,
    project: retroOptionsAt(target === undefined ? env.repoRoot : target.root),
    now,
    state: (routes) => stateOf(ledgerBeside(assets, false).real, repo, routes),
  });
  if (due === undefined) return undefined;
  const line = `${due}; run orch.py retro-check --repo ${repo}`;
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
  target?: RepoTarget,
): (plan: Plan) => string | undefined {
  const advised = new Map<string, string | undefined>();
  return (plan) => {
    const named = planRepo(plan, fallback);
    const key = named ?? "";
    if (!advised.has(key)) advised.set(key, retroAdvisory(env, named, Date.parse(stamp), target));
    return advised.get(key);
  };
}
