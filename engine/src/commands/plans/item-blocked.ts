// `_blocked_item_advisory` (orch_item.py): a change into a blocked or needs-owner state asks for a
// friction row, unless the ledger holds one for the row's ID or Ref since the row was unblocked.
import { cleanRef } from "../../projection/clean-ref.ts";
import { shellQuote } from "../../supervision/text.ts";
import { ledgerBeside } from "../ledger/common.ts";
import { frictionLogged, refKey } from "../ledger/friction-logged.ts";
import { logAssets } from "../ledger/log-assets.ts";
import { itemRepo, repoOf } from "../ledger/log-repo.ts";
import { decisionKeys, forgeRepo, planRepo } from "./plan-fields.ts";
import type { Plan, PlansEnv } from "./plan-file.ts";
import { unblockedAt, type Layout, type Row } from "./table.ts";

const NOTE = '--note "${FRICTION_NOTE:?set a one-line obstacle summary}"';

/** The board settings the advisory reads (`plans.warn_blocked_without_friction` is `unblocks`). */
type Settings = {
  readonly unblocks: boolean;
  readonly defaultRepo: string | undefined;
  readonly forgeBatch: number | undefined;
};

/** The `(repo, ref)` keys of the row: its ID, each forge issue or text part of its Ref, the Ref. */
function refsOf(
  env: PlansEnv,
  alias: (name: string) => string,
  [id, ref, repo]: readonly [string, string, string],
  named: string | undefined,
  batch: number | undefined,
): Set<string> {
  const refs = new Set<string>();
  const add = (owner: string, text: string): void => {
    const key = cleanRef(text);
    if (key !== null) refs.add(refKey(owner, key));
  };
  add(repo, id);
  for (const key of decisionKeys(ref, forgeRepo(named ?? `local/${repo}`), batch)) {
    if (key.startsWith("text:")) {
      for (const part of key.slice("text:".length).replaceAll(";", ",").split(",")) add(repo, part);
      continue;
    }
    const cut = key.lastIndexOf("#");
    const [name, n] = [key.slice(0, cut), key.slice(cut + 1)];
    const linked = repoOf(name, env, alias);
    for (const form of [`#${n}`, `PR-${n}`, `${name}#${n}`, `github.com/${name}#${n}`])
      add(linked, form);
    for (const kind of ["issues", "pull"]) add(linked, `https://github.com/${name}/${kind}/${n}`);
  }
  add(repo, ref);
  return refs;
}

function advisory(env: PlansEnv, settings: Settings, at: Located, now: number): string | undefined {
  const [plan, layout, row, ref] = at;
  const assets = logAssets(env.cwd, env.assetsPath, env.env, true);
  const named = planRepo(plan, settings.defaultRepo);
  // Without a Repo field Python names the folder, or `unknown` when it cannot.
  const repo =
    (named ?? "") === ""
      ? (itemRepo(env, assets.repoKey) ?? "unknown")
      : repoOf(named ?? "", env, assets.repoKey);
  const refs = refsOf(env, assets.repoKey, [row.id, ref, repo], named, settings.forgeBatch);
  const since = unblockedAt(plan, layout, row.id);
  if (frictionLogged(ledgerBeside(assets, false).real, assets, refs, since, now)) return undefined;
  const command = ["orch.py", "log", "--event", "friction", "--ref", row.id, "--repo", repo];
  return `item ${row.id} is blocked/needs-owner with no friction logged; run: ${command.map(shellQuote).join(" ")} ${NOTE}; file repo or tool gaps separately`;
}

/** The plan, its Items table, the changed row and its Ref after the change. */
type Located = readonly [Plan, Layout, Row, string];

/**
 * The advisory of a change into a blocked state, once per call: `editPlan` decides the edit again
 * under the lock, and the ledger is read once. `stamp` has whole seconds, as accepted ledger times do.
 */
export function blockedAdvisor(
  env: PlansEnv,
  settings: Settings,
  stamp: string,
): (at: Located) => string | undefined {
  const advised = new Map<string, string | undefined>();
  return (at) => {
    if (!settings.unblocks) return undefined;
    const key = JSON.stringify([at[2].id, at[3], at[0].plain]);
    if (!advised.has(key)) advised.set(key, advisory(env, settings, at, Date.parse(stamp)));
    return advised.get(key);
  };
}
