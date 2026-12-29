import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { repository } from "../ledger/forge-ref.ts";
import { named } from "./node-round-helpers.ts";
import type { Row } from "./projection.ts";
import { pythonRegex } from "./round-adapters.ts";

// The full-mode advisory preserves argv order and only suggests items from this checkout.
export function unresolvedRetry(
  identity: Row | undefined,
  remotes: Set<string>,
  inputClaim: string,
  project: string,
  argv: readonly string[],
): string | undefined {
  if (
    identity?.kind !== "unverified" &&
    identity?.external !== "unverified" &&
    identity?.kind !== "unknown"
  )
    return undefined;
  const id = named(identity.item_id) ?? named(identity.local_id)?.slice(3) ?? "";
  const numeric = pythonRegex("^[1-9][0-9]*\\Z").test(id);
  const choices = numeric ? remoteChoices(identity, remotes, id, project, inputClaim) : [];
  const retries = (choices.length ? choices.map(shellQuote) : ['"${FULL_REF:?}"']).map((value) => {
    const args = argv.map((arg, i) =>
      argv[i - 1] === "--ref"
        ? value
        : arg.startsWith("--ref=")
          ? "--ref=" + value
          : shellQuote(arg),
    );
    return "orch.py review-round " + args.join(" ");
  });
  const note = !numeric && id ? "unsupported nonnumeric item ID; " : "";
  const candidates = choices.join(", ") || `none (${note}set FULL_REF to a verified item)`;
  return `advisory: unresolved input; candidates: ${candidates}; retry: ${retries.join(" or ")}`;
}

function sameRepo(claim: string, repo: string, project: string): boolean {
  const fold = (name: string) => (repo.startsWith("github.com/") ? name.toLowerCase() : name);
  const path = repo.slice(repo.indexOf("/") + 1);
  if (claim.includes("/")) {
    const stripped = claim.endsWith(".git") ? claim.slice(0, -4) : claim;
    const slash = stripped.indexOf("/");
    const host = stripped.slice(0, slash).toLowerCase();
    const rest = stripped.slice(slash + 1);
    if (host.includes(".") || host.includes(":") || host === "localhost") {
      const full = repository(host + "/" + rest);
      if (full !== null && rest.includes("/")) return fold(full) === fold(repo);
      if (full !== null && fold(full) === fold(repo)) return true;
    }
    return fold(stripped) === fold(path);
  }
  const names = [
    repo.replaceAll("/", "-"),
    path.replaceAll("/", "-"),
    path.slice(path.lastIndexOf("/") + 1),
    project,
  ];
  return names.some((name) => fold(name) === fold(claim));
}

export function remoteChoices(
  identity: Row,
  remotes: Set<string>,
  id: string,
  project: string,
  inputClaim: string,
): string[] {
  const choices: string[] = [];
  const claim =
    identity.kind === "unknown"
      ? String(identity.authority) + "/" + String(identity.repo_path)
      : inputClaim;
  for (const remote of [...remotes].sort()) {
    const repo = repository(remote);
    if (repo === null) continue;
    const github = repo.startsWith("github.com/");
    if (
      identity.kind === "unknown" ? claim !== repo : claim !== "" && !sameRepo(claim, repo, project)
    )
      continue;
    if (github) choices.push(repo + "#" + id);
    else {
      const scheme = repo.split("/")[0]?.endsWith(":443") === true ? "http" : "https";
      const base = scheme + "://" + repo + "/-/";
      choices.push(base + "merge_requests/" + id);
      if (identity.item_kind !== "pr" && identity.external !== "unverified")
        choices.push(base + "issues/" + id);
    }
  }
  return choices;
}
