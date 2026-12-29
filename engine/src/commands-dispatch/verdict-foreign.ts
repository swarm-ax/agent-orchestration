// A pull request ref checked from a checkout none of whose remotes is that repository: Python's claim
// rules leave the receipt's ref unproven and `dispatch_check_cmd` refuses before reading the
// observation. Modelled only where no other row can stand for the pull request.
import { aliasRepo, repoAliases } from "../commands/landing/identity.ts";
import { git } from "../commands/ledger/log-repo.ts";
import { preference } from "../core/entry.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import type { Accepted } from "./receipt-lookup.ts";
import { action, type DispatchEnv, type DispatchResult, handled } from "./result.ts";
import { numbered, ownPolicy, parseGithubRemote, PULL } from "./verdict-subject.ts";

/** Whether every remote names a GitHub repository, and none of them `path`. */
function provenElsewhere(env: DispatchEnv, path: string): boolean {
  if (env.env === undefined) return false;
  const where = { cwd: env.cwd, env: env.env };
  const names = git(where, ["remote"]).stdout.split("\n");
  return names
    .filter((name) => name !== "")
    .every((name) => {
      const url = git(where, ["remote", "get-url", "--", name]).stdout.trim();
      const parsed = parseGithubRemote(url);
      return parsed !== undefined && parsed !== `github.com/${path}`;
    });
}

export function unprovenForeignPull(
  ref: string,
  { row, assets, view }: Accepted,
  env: DispatchEnv,
): DispatchResult | undefined {
  const [, path = "", number = ""] = PULL.exec(ref) ?? [];
  const { repo, run_id: run } = row;
  const aliases = repoAliases(assets);
  if (
    path === "" ||
    // Python shortens a longer ref in the advisory.
    ref.length >= 64 ||
    typeof repo !== "string" ||
    (aliasRepo(repo, aliases) ?? repo) !== repo ||
    row.ref !== cleanRef(ref) ||
    row.exact_shorthand === true ||
    row.ref_shadow !== undefined ||
    view.malformed !== 0 ||
    preference(assets, "review.repo_transfers") !== undefined ||
    ownPolicy(repo, assets, env, false)
  )
    return undefined;
  const names = numbered(number);
  const related = view.entries.some(({ row: other }) => {
    if (other.event === "select-receipt" && other.run_id === run && other.ref === row.ref)
      return false;
    if (other.event === "identity-correction") return true;
    return other.ref !== undefined && (typeof other.ref !== "string" || names(other.ref));
  });
  if (related || !provenElsewhere(env, path)) return undefined;
  return handled(1, [
    `advisory: ${ref} (dispatch) current=same shadow=unresolved`,
    action("pass the same --ref used for select"),
  ]);
}
