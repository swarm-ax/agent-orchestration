// The `ref_identity` `orch.py` stamps on the rows of a pick, for the ref forms already ported. A
// `Map`, as the native binary cannot put a typed object into a parsed row.
import { PULL, subjectOf } from "../commands-dispatch/verdict-subject.ts";
import type { PyJson, PyObject } from "../commands/landing/forge/py-json.ts";
import { portedRef, refIdentity } from "../commands/ledger/attempt.ts";
import type { YamlMap } from "../core/yaml.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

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
  // A local label the ledger would rewrite names its row otherwise than the input does.
  if (!portedRef(ref) || cleanRef(ref) !== ref) deferNow("ref form needs the claim rules");
  for (const [key, value] of Object.entries(refIdentity(repo, ref))) identity.set(key, value);
  return identity;
}
