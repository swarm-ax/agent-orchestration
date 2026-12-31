// Review labels and write-once identities have different rules. Only a verified ForgeItem
// keeps its slashes in the ledger. An unmatched claim still gets an unverified identity.
import { stripUrlCredentials as stripCredentials } from "../../plan-catalog/ref-credentials.ts";
import { forgeRepoIdentity, parseForgeItem } from "../landing/forge-item.ts";
import { landingRemoteRepo } from "../landing/forge/remotes.ts";
import { repository, type ForgeRef } from "../ledger/forge-ref.ts";
import { classifySpelling, witnessToken } from "./identity-witnesses.ts";
import { cleanRef } from "./node-round-adapters.ts";
import * as h from "./node-round-helpers.ts";
import * as ad from "./round-adapters.ts";

export function stripUrlCredentials(value: string): string {
  try {
    return stripCredentials(value);
  } catch (error) {
    if (error instanceof RangeError) return h.defer("invalid bracketed review URL");
    throw error;
  }
}
export { numberedHistory, sameShadow } from "./identity-witnesses.ts";
export { unresolvedRetry } from "./round-retry.ts";
const number = ad.pythonRegex(String.raw`^(?:pr[-_ #]+|#)?([0-9]+)\Z`, "i");
const route = ad.pythonRegex(
  String.raw`^(https?://[^/?#]+/)([^?#]+)/(pulls?|pull-requests|issues|merge_requests)/([1-9][0-9]*)(?:/[^?#]*)?(?:[?#].*)?\Z`,
  "i",
);
const hash = ad.pythonRegex(String.raw`^(.+)#([A-Za-z0-9][A-Za-z0-9_.:-]*)\Z`, "s");
const bare = ad.pythonRegex(String.raw`^[A-Za-z0-9_.~-]+\Z`);
const localPath = ad.pythonRegex(String.raw`^(?:[/~\\]|\.\.?/|[A-Za-z]:[/\\])`);
const external = ad.pythonRegex(String.raw`^pr-[1-9][0-9]*\Z`, "i");

function claim(ref: string): ForgeRef | undefined {
  if (ref.includes("://")) {
    const [, prefix, path, kind, item] =
      route.exec(ref.replaceAll(ad.pythonRegex("[\\t\\r\\n]", "g"), "")) ?? [];
    if (h.isStr(prefix) && h.isStr(path) && h.isStr(kind) && h.isStr(item)) {
      const url = prefix + path.replace(ad.pythonRegex("/-\\Z"), "");
      const repo = ad.pythonRegex("^[ -~]+\\Z").test(url) ? landingRemoteRepo(url) : null;
      const name = repo === null ? null : repository(repo);
      if (name !== null) return { ref, name, route: kind.toLowerCase(), item };
    }
    return { ref, name: "", item: "" };
  }
  if (number.test(ref)) return undefined;
  const [, name, item] = hash.exec(ref) ?? [];
  if (h.isStr(name) && h.isStr(item))
    return { ref, name: name.endsWith(".git") ? name.slice(0, -4) : name, item };
  if (ref.includes("#") || ad.pythonRegex("^https?:-", "i").test(ref))
    return { ref, name: "", item: "" };
  return undefined;
}

export function rawClaim(ref: string): readonly [string, string | null, string] | undefined {
  const short = number.exec(ref);
  if (short !== null)
    return ["", ref.slice(0, 2).toLowerCase() === "pr" ? "pr" : null, short[1] ?? ""];
  const f = claim(ref);
  return (
    f && [f.name, f.route === undefined ? null : f.route === "issues" ? "issue" : "pr", f.item]
  );
}

function classifyRef(a: h.Row) {
  const raw = ad.strip(stripUrlCredentials(h.named(a.ref) ?? ""));
  const forge = claim(raw);
  const local = cleanRef(raw) ?? (typeof a.ref === "string" ? "item" : "");
  const parsed = parseForgeItem(raw);
  const label = parsed ? raw : local;
  const item = forge
    ? forge.item || undefined
    : (witnessToken(number.exec(raw)?.[1] ?? "") ?? undefined);
  return { raw, forge, label, item, parsed, local, localId: a.ref === "" ? "item" : raw };
}

export const classify: typeof classifyRef = classifyRef;
// A port qualifies a host even when it has no dots. Only the exact authority can match.
function resolveForge(forge: ForgeRef, fetched: Set<string>, named: boolean): h.Row {
  const host = forge.name.split("/")[0] ?? "";
  const port = host.includes(":") && forge.name.split("/").length >= 3;
  if (port) {
    const name = host.toLowerCase() + forge.name.slice(host.length);
    if (!fetched.has(name)) return ad.forgeIdentity(forge, new Set<string>(), false);
    return ad.forgeIdentity({ ...forge, name }, new Set([name]), false);
  }
  return ad.forgeIdentity(forge, fetched, named);
}

export function resolveRoundRef(
  ref: ReturnType<typeof classify>,
  fetched: Set<string>,
  named: boolean,
): h.Row | undefined {
  const { raw, forge, parsed } = ref;
  if (parsed && !fetched.has(forgeRepoIdentity(parsed.repo))) ref.label = ref.local;
  if (forge?.name.includes("/") === true) return resolveForge(forge, fetched, named);
  const short = number.exec(raw)?.[1];
  if (forge || (short !== undefined && !external.test(raw))) {
    const name = forge?.name ?? "";
    return {
      version: 1,
      kind: "unverified",
      item_kind: short !== undefined && raw.toLowerCase().startsWith("pr") ? "pr" : "unknown",
      item_id: short ?? forge?.item ?? "",
      claim: bare.test(name) ? name : "",
    };
  }
  if (!ref.local) return undefined;
  const local_id = localPath.test(raw)
    ? raw.replace(ad.pythonRegex("[/\\\\]+\\Z"), "").split(ad.pythonRegex("[/\\\\]")).at(-1)
    : ref.localId;
  return {
    version: 1,
    kind: "local",
    namespace: null,
    local_id,
    ...(external.test(raw) ? { external: "unverified" } : {}),
  };
}

// A cleaned label alone is not a witness for a path with a forge route or a
// transport marker. The exact shorthand may still bind a self-review.
export function matchesSpelling(ref: ReturnType<typeof classify>, reader: string): boolean {
  if (reader !== "self-review" || ref.forge) return true;
  if (ref.raw === "item") return false;
  if (ref.raw === ref.label) return true;
  return [ref.raw, ref.label].every((value) => classifySpelling(value).shape === "local");
}
