// The subject of a `scope --ref`: `_resolve_input` over the checkout's fetch remotes and
// `_review_checkout_ref`, for the spellings the port models.
import { pythonRegex } from "../../parity/regex.ts";
import { refIdentity, safeRef } from "../ledger/attempt.ts";
import { fetchedRepositories, forgeIdentity } from "../ledger/forge-ref.ts";
import type { Where } from "../ledger/log-repo.ts";
import type { Git } from "./refs.ts";
import { reviewCheckoutRef } from "./round-ref.ts";
import { claimOf, forgeKey, ROUTE, type Subject } from "./scope-ref.ts";

/** The non-local spellings this port models; a URL holds no user info, query or fragment. */
const SPELLED = pythonRegex(
  String.raw`^(?:#|[Pp][Rr]-)[1-9][0-9]*\Z|^[A-Za-z0-9][A-Za-z0-9._-]*(?::[0-9]+)?(?:/[A-Za-z0-9._~-]+)+#[1-9][0-9]*\Z`,
);
const PR_DASH = pythonRegex(String.raw`^PR-[1-9][0-9]*\Z`, "i");
const BARE = pythonRegex(String.raw`^[A-Za-z0-9_.~-]+\Z`);

/**
 * The subject of a `--ref` this port models, or `undefined`. `checkoutRef` answers the ledger key
 * and `remotes` the repositories the checkout fetches from; a bare local label reads neither.
 */
function scopeSubject(
  raw: string,
  repo: string,
  checkoutRef: (raw: string) => string,
  remotes: () => ReadonlySet<string>,
): Subject | undefined {
  const url = raw.includes("://");
  if (url ? !ROUTE.test(raw) : !SPELLED.test(raw)) return undefined;
  const claim = claimOf(raw);
  if (claim === undefined || (url && claim.name === "")) return undefined;
  if (claim.name.startsWith("localhost:")) return undefined;
  const ref = checkoutRef(raw);
  const { name, item, route } = claim;
  const local = { version: 1, kind: "local", namespace: repo, local_id: raw };
  const base = { raw, ref, repo, claim };
  if (PR_DASH.test(raw))
    return {
      ...base,
      identity: { ...local, external: "unverified" },
      key: { kind: "claim", repo, item: raw },
    };
  if (!name.includes("/")) {
    const stated = BARE.test(name) ? name : "";
    const identity = {
      version: 1,
      kind: "unverified",
      item_kind: claim.kind ?? "unknown",
      item_id: item,
      claim: stated,
    };
    return { ...base, identity, key: undefined };
  }
  const forge = route === undefined ? { ref, name, item } : { ref, name, item, route };
  const identity = forgeIdentity(forge, remotes(), false);
  if (identity.kind === "unverified") return { ...base, identity, key: undefined };
  const found = `${String(identity.authority)}/${String(identity.repo_path)}`;
  return { ...base, identity, key: forgeKey(String(identity.kind), found, item, url) };
}

/** The subject of the `--ref` of a receipt written from the checkout at `where`. */
export function receiptSubject(
  raw: string,
  repo: string,
  where: Where,
  git: Git,
): Subject | undefined {
  if (safeRef(raw)) {
    const key = { kind: "local", repo, item: raw };
    return { raw, ref: raw, repo, claim: undefined, identity: refIdentity(repo, raw), key };
  }
  return scopeSubject(
    raw,
    repo,
    (ref) => reviewCheckoutRef(git, ref),
    () => fetchedRepositories(where),
  );
}
