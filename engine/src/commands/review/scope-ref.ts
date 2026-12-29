// Non-local `--ref` resolution for `orch scope`: `#N`, `PR-N`, `owner/repo#N`,
// `host/owner/repo#N`, and forge PR/issue/MR URLs, matching `_review_checkout_ref`
// and `orch_gate_identity_refs._resolve_input`.
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { forgeRepoIdentity, parseForgeItem } from "../landing/forge-item.ts";
import { refIdentity, safeRef } from "../ledger/attempt.ts";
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
/** Matches clean forge URLs without credentials, query strings, or fragments (`_ROUTE`). */
const ROUTE_URL = pythonRegex(
  String.raw`^https?://([^/@?#]+)/(.+)/(pulls?|pull-requests|issues|merge_requests)/([1-9][0-9]*)(?:/[^?#]*)?\Z`,
  "i",
);

function parseUrlRef(label: string): ForgeRef | undefined {
  const github = forgeRef(label);
  if (github !== undefined) return github;
  const match = ROUTE_URL.exec(label);
  if (match === null) return undefined;
  const host = (match[1] ?? "").toLowerCase();
  const rawPath = match[2] ?? "";
  const route = (match[3] ?? "").toLowerCase();
  const item = match[4] ?? "";
  const path = rawPath.endsWith("/-") ? rawPath.slice(0, -2) : rawPath;
  const name = repository(`${host}/${path}`);
  if (name === null) return undefined;
  return { ref: label, name, item, route };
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
  const forge = label.includes("://") ? parseUrlRef(label) : forgeRef(label);
  if (forge !== undefined) {
    const fetched = fetchedRepositories(where);
    const kept = forge.route === undefined ? parseForgeItem(label) : undefined;
    const ref =
      kept !== undefined && fetched.has(forgeRepoIdentity(kept.repo))
        ? label
        : (cleanRef(label) ?? cleanLabel(label));
    return { ref, identity: forgeIdentity(forge, fetched, false), local: false };
  }
  if (safeRef(label)) {
    return { ref: label, identity: refIdentity(repo, label), local: true };
  }
  return undefined;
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
