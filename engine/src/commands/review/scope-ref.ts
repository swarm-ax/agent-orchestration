// Non-local `--ref` resolution for `orch scope`: `#N`, `PR-N`, `owner/repo#N`,
// `host/owner/repo#N`, and forge PR/issue/MR URLs, matching `_review_checkout_ref`
// and `orch_gate_identity_refs._resolve_input`.
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { forgeRepoIdentity, parseForgeItem } from "../landing/forge-item.ts";
import { landingRemoteRepo } from "../landing/forge/remotes.ts";
import { aliasRepo, type Aliases } from "../landing/identity.ts";
import { refIdentity, safeRef } from "../ledger/attempt.ts";
export { aliasRepo, type Aliases };
import {
  cleanLabel,
  fetchedRepositories,
  forgeIdentity,
  forgeRef,
  repository,
  type ForgeRef,
} from "../ledger/forge-ref.ts";
import type { Where } from "../ledger/log-repo.ts";

export type RefIdentity = Record<string, unknown>;
export type ResolvedScopeRef = { ref: string; identity: RefIdentity; local: boolean };

const HASH_REF = pythonRegex(String.raw`^#[0-9]{1,32}\Z`);
const PR_DASH_REF = pythonRegex(String.raw`^pr-[1-9][0-9]{0,31}\Z`, "i");
const PORT_SHORT = pythonRegex(
  String.raw`^([A-Za-z0-9][A-Za-z0-9._-]*:[0-9]{1,5}(?:/[A-Za-z0-9._-]+)+)#([1-9][0-9]{0,8})\Z`,
);
/** Matches clean forge URLs without credentials, query strings, or fragments (`_ROUTE`). */
const ROUTE_URL = pythonRegex(
  String.raw`^(https?)://([^/@?#\[\]\s]+)/(.+)/(pulls?|pull-requests|issues|merge_requests)/([1-9][0-9]*)(?:/[^?#\s\x00-\x1f\x7f]*)?\Z`,
  "i",
);

function parseUrlRef(label: string): ForgeRef | undefined {
  const match = ROUTE_URL.exec(label);
  if (match === null) return undefined;
  const scheme = (match[1] ?? "").toLowerCase();
  const authority = (match[2] ?? "").toLowerCase();
  const rawPath = match[3] ?? "";
  const route = (match[4] ?? "").toLowerCase();
  const item = match[5] ?? "";
  const path = rawPath.endsWith("/-") ? rawPath.slice(0, -2) : rawPath;
  const normalized = landingRemoteRepo(`${scheme}://${authority}/${path}`);
  const name = normalized === null ? null : repository(normalized);
  if (name === null) return undefined;
  return { ref: label, name, item, route };
}

function parsePortShort(label: string): ForgeRef | undefined {
  const match = PORT_SHORT.exec(label);
  if (match === null) return undefined;
  const rawPath = match[1] ?? "";
  const item = match[2] ?? "";
  const stripped = rawPath.endsWith(".git") ? rawPath.slice(0, -4) : rawPath;
  const name = repository(stripped);
  return name === null ? undefined : { ref: label, name, item };
}

/**
 * Resolves a raw `scope --ref` string to its ledger key and `ref_identity`.
 * Returns `undefined` for unported or malformed/credentialed URL spellings.
 */
export function resolveScopeRef(
  raw: string,
  repo: string,
  where: Where,
): ResolvedScopeRef | undefined {
  const label = raw.trim();
  if (label === "") return undefined;
  if (HASH_REF.test(label) || PR_DASH_REF.test(label)) {
    return { ref: label, identity: refIdentity(repo, label), local: false };
  }
  const portShort = label.includes("://") ? undefined : parsePortShort(label);
  const forge = label.includes("://") ? parseUrlRef(label) : (forgeRef(label) ?? portShort);
  if (forge !== undefined) {
    const fetched = fetchedRepositories(where);
    const kept = forge.route === undefined ? parseForgeItem(label) : undefined;
    const keptRepo = kept?.repo ?? (portShort !== undefined ? forge.name : undefined);
    const ref =
      keptRepo !== undefined && fetched.has(forgeRepoIdentity(keptRepo))
        ? label
        : (cleanRef(label) ?? cleanLabel(label));
    return { ref, identity: forgeIdentity(forge, fetched, false), local: false };
  }
  if (safeRef(label)) {
    return { ref: label, identity: refIdentity(repo, label), local: true };
  }
  return undefined;
}

/** True when `actual` and `expected` name the same verified forge item (ignoring `proof` / ref spelling). */
export function sameForgeItem(
  actual: unknown,
  expected: Readonly<Record<string, unknown>>,
): boolean {
  if (!(actual instanceof Map)) return false;
  if (typeof expected.authority !== "string" || typeof expected.repo_path !== "string") {
    return false;
  }
  if (typeof expected.item_id !== "string" || typeof expected.kind !== "string") return false;
  return (
    actual.get("authority") === expected.authority &&
    actual.get("repo_path") === expected.repo_path &&
    actual.get("item_id") === expected.item_id &&
    actual.get("kind") === expected.kind
  );
}

/** True when `actual` is a verified forge item distinct from `expected` (64-char key collision). */
export function distinctForgeItem(
  actual: unknown,
  expected: Readonly<Record<string, unknown>>,
): boolean {
  if (!(actual instanceof Map)) return false;
  for (const key of ["authority", "repo_path", "item_id", "kind"]) {
    if (typeof actual.get(key) !== "string" || typeof expected[key] !== "string") return false;
  }
  return !sameForgeItem(actual, expected);
}

/** True when a legacy row without `ref_identity` has a `ref` naming the same forge item. */
export function isLegacyForgeMatch(
  entryRef: unknown,
  expected: Readonly<Record<string, unknown>>,
): boolean {
  if (typeof entryRef !== "string") return false;
  const item = parseForgeItem(entryRef);
  if (item === undefined) return false;
  const slash = item.repo.indexOf("/");
  if (slash < 0) return false;
  return (
    item.repo.slice(0, slash) === expected.authority &&
    item.repo.slice(slash + 1) === expected.repo_path &&
    item.itemId === expected.item_id
  );
}

/** Compares a decoded ledger `ref_identity` Map against an expected identity record. */
export function sameRefIdentity(
  actual: unknown,
  expected: Readonly<Record<string, unknown>>,
): boolean {
  if (!(actual instanceof Map)) return false;
  const keys = Object.keys(expected);
  if (actual.size !== keys.length) return false;
  for (const key of keys) {
    const got: unknown = actual.get(key);
    const want = expected[key];
    if (typeof want === "object" && want !== null && !Array.isArray(want)) {
      if (!sameRefIdentity(got, want as Record<string, unknown>)) return false;
    } else if (got !== want) {
      return false;
    }
  }
  return true;
}
