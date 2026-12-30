import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { repository } from "../ledger/forge-ref.ts";
import { named } from "./node-round-helpers.ts";
import type { Row } from "./projection.ts";
import { pythonRegex } from "./round-adapters.ts";

// The full-mode advisory preserves argv order and only suggests items from this checkout.
export function unresolvedRetry(
  identity: Row | undefined,
  remotes: Set<string>,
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
  const choices = numeric ? remoteChoices(identity, remotes, id) : [];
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

function remoteChoices(identity: Row, remotes: Set<string>, id: string) {
  const choices: string[] = [];
  const claim =
    identity.kind === "unknown"
      ? String(identity.authority) + "/" + String(identity.repo_path)
      : (named(identity.claim) ?? "");
  for (const remote of [...remotes].sort()) {
    const repo = repository(remote);
    if (repo === null) continue;
    const github = repo.startsWith("github.com/");
    const name = github ? claim.toLowerCase() : claim;
    if (identity.kind === "unknown" && name !== repo) continue;
    const dashed = repo.slice(repo.indexOf("/") + 1).replaceAll("/", "-");
    if (name && name !== repo && !repo.endsWith("/" + name) && name !== dashed) continue;
    if (github) choices.push(repo + "#" + id);
    else {
      const scheme = repo.split("/")[0]?.endsWith(":443") === true ? "http" : "https";
      const base = scheme + "://" + repo + "/-/";
      choices.push(base + "merge_requests/" + id);
      if (identity.item_kind !== "pr") choices.push(base + "issues/" + id);
    }
  }
  return choices;
}
