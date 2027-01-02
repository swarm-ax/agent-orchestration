import { localPlanRef } from "../commands-dispatch/verdict-subject.ts";
import { checkoutForgeRemotes } from "../commands/landing/forge/remotes.ts";
import { portedRef, refIdentity, unverified } from "../commands/ledger/attempt.ts";
import { git, type Where } from "../commands/ledger/log-repo.ts";
import { splitLines } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow } from "./types.ts";

const CLAIM = pythonRegex(
  String.raw`^(?:([A-Za-z.]+/[A-Za-z0-9_.~-]+/[A-Za-z0-9_.~-]+))?#([A-Za-z0-9][A-Za-z0-9_.:-]*)\Z`,
);
const NUMBER = pythonRegex(String.raw`^[0-9]+\Z`);

const ROUTE = pythonRegex(
  String.raw`^https://(github\.com/[a-z0-9-]+/[a-z0-9_.-]+)/(pull|issues)/([1-9][0-9]{0,8})\Z`,
);

type SelectRef = { identity: Record<string, unknown>; claimItem?: string };

/** Identity for a ported non-canonical ref, plus the item spelling needed by the hold readers. */
export function selectRef(ref: string, repo: string, where: Where): SelectRef {
  if (portedRef(ref) || localPlanRef(ref)) return { identity: refIdentity(repo, ref) };
  const url = ROUTE.exec(ref);
  if (url !== null) {
    const [, name = "", route = "", item = ""] = url;
    if (!name.endsWith(".git") && !name.split("/").some((part) => part === "." || part === ".."))
      return githubClaim(name, item, where, route);
  }
  const [, name, item] = CLAIM.exec(ref) ?? [];
  // Ledger keys strip trailing hyphens, so a saved round may spell a different item.
  if (
    item === undefined ||
    item.endsWith("-") ||
    NUMBER.test(item) ||
    (name !== undefined && !name.toLowerCase().startsWith("github.com/"))
  )
    return deferNow("ref form needs the claim rules");
  if (name === undefined) return { claimItem: item, identity: unverified("") };

  const claim = name.endsWith(".git") ? name.slice(0, -4) : name;
  return githubClaim(claim, item, where);
}

/** The claim of `github.com/owner/name#N` in a checkout where no remote proves it. */
export function unprovenPull(path: string, number: string, where: Where): SelectRef | undefined {
  const claim = githubClaim(`github.com/${path}`, number, where);
  return claim.identity["kind"] === "unverified" ? claim : undefined;
}

function githubClaim(claim: string, item: string, where: Where, route?: string): SelectRef {
  const endpoint = claim.toLowerCase();
  const kind = route === "issues" ? "issue" : "pr";
  const path = endpoint.slice("github.com/".length);
  const valid = path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
  const read = (args: readonly string[]) => git(where, args);
  const listed = read(["remote"]);
  if (
    valid &&
    listed.code === 0 &&
    checkoutForgeRemotes(read, endpoint, splitLines(listed.stdout)).length > 0
  ) {
    return {
      claimItem: item,
      identity: {
        version: 1,
        authority: "github.com",
        repo_path: path,
        kind,
        item_id: item,
        proof: route === undefined ? { fetch: endpoint } : { fetch: endpoint, route },
      },
    };
  }
  // _REPO requires a lowercase host even though _qualified folds it when checking proof.
  const unproved = claim.startsWith("github.com/") && !path.endsWith("/") ? claim : "";
  const itemKind = route === undefined ? "unknown" : kind;
  return {
    claimItem: item,
    identity: { ...unverified(item), claim: unproved, item_kind: itemKind },
  };
}
