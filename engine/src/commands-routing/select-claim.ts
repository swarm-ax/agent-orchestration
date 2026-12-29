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

type SelectRef = { identity: Record<string, unknown>; claimItem?: string };

/** Identity for a ported non-canonical ref, plus the item spelling needed by the hold readers. */
export function selectRef(ref: string, repo: string, where: Where): SelectRef {
  if (portedRef(ref)) return { identity: refIdentity(repo, ref) };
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
  const endpoint = claim.toLowerCase();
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
        kind: "pr",
        item_id: item,
        proof: { fetch: endpoint },
      },
    };
  }
  // _REPO requires a lowercase host even though _qualified folds it when checking proof.
  const unproved = claim.startsWith("github.com/") && !path.endsWith("/") ? claim : "";
  return { claimItem: item, identity: { ...unverified(item), claim: unproved } };
}
