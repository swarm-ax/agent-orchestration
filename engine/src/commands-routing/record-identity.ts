// The repo name and `ref_identity` `orch.py` stamps on the rows of a pick, for the ref forms
// already ported. A `Map`, as the native binary cannot put a typed object into a parsed row.
import { realpathSync } from "node:fs";

import { rowToPyObject } from "../commands-dispatch/dispatch-ledger.ts";
import { PULL, subjectOf } from "../commands-dispatch/verdict-subject.ts";
import type { PyJson, PyObject } from "../commands/landing/forge/py-json.ts";
import { repoAliases } from "../commands/landing/identity.ts";
import { localStamp } from "../commands/ledger/clock.ts";
import { repoOf, toplevel } from "../commands/ledger/log-repo.ts";
import type { YamlMap } from "../core/yaml.ts";
import { selectRef } from "./select-claim.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

/** The `ts` of the rows, in the offset of an explicit `--now`. */
export const stampText = (host: { now: { ms: number } }, env: RoutingEnv): string =>
  env.clock?.stamp ?? localStamp(new Date(host.now.ms));

/** Python reads the policy of the `--repo-dir` itself, this port the one at the checkout's root. */
export function requireRoot(where: { cwd: string; env: RoutingEnv["env"] }): string {
  const top = toplevel(where);
  if (top === undefined || realpathSync.native(where.cwd) !== realpathSync.native(top))
    return deferNow("a --repo-dir below the checkout root needs Python");
  return top;
}

/** `_ledger_repo` of a name, or of the checkout for a blank one. */
export function repoNamer(
  assets: YamlMap,
  where: { cwd: string; env: RoutingEnv["env"] },
): (name: string) => string {
  const aliases = repoAliases(assets);
  return (name) =>
    repoOf(name, where, aliases) ?? deferNow("selection requires a repository identity");
}

export function identityOf(ref: string, repo: string, assets: YamlMap, env: RoutingEnv): PyObject {
  const identity = new Map<string, PyJson>();
  const pull = PULL.exec(ref);
  if (pull !== null) {
    // Defers unless the checkout is that repository and one of its remotes fetches the ref's.
    subjectOf(ref, repo, assets, env);
    const path = pull[1] ?? "";
    identity.set("version", 1).set("authority", "github.com").set("repo_path", path);
    identity.set("kind", "pr").set("item_id", pull[2] ?? "");
    identity.set("proof", new Map<string, PyJson>([["fetch", `github.com/${path}`]]));
    return identity;
  }
  return rowToPyObject(selectRef(ref, repo, env).identity);
}
