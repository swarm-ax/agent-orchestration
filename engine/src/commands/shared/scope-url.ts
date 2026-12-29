// Clean PR/issue URL and stored flattened-label validation for native `scope --ref`.
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";

const FLAT = pythonRegex(String.raw`^https?:-`, "i");
const WEB = pythonRegex(String.raw`^\s*https?://`, "i");

// Lowercase RFC 1123 DNS host (1..63-char labels, alphabetic 2..63-char TLD, total <= 253 chars,
// no port/credentials/IP literal/`..`).
const DNS_HOST = String.raw`(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}`;
const CLEAN_SCOPE_URL = pythonRegex(
  String.raw`^https://(${DNS_HOST})/((?:[A-Za-z0-9._-]+/)+[A-Za-z0-9._-]+)/(pull|issues)/([1-9][0-9]*)\Z`,
);
const STORED_FLAT_LABEL = pythonRegex(
  String.raw`^https:-(${DNS_HOST})-([A-Za-z0-9._]+(?:-[A-Za-z0-9._]+)+)-(pull|issues)-([1-9][0-9]*)\Z`,
);
const ROUTE_WORD = pythonRegex(
  String.raw`^(?:pulls?|pull-requests|issues|merge_requests|-)\Z`,
  "i",
);
const FLAT_ROUTE_WORD = pythonRegex(
  String.raw`(?:^|-)(?:pulls?|pull-requests|issues|merge_requests)(?:-|\Z)`,
  "i",
);
const MAX_DNS_HOST = 253;
const MAX_FLAT_LABEL = 63;

/** True when `cleanRef(ref)` flattens an `http:`/`https:` input into `https?:-...` (not `://`). */
export const isFlatRef = (ref: string): boolean => !WEB.test(ref) && FLAT.test(cleanRef(ref) ?? "");

/** True when `value` is a clean PR or issue URL whose `scope` behavior matches Python exactly. */
export function isCleanScopeRefUrl(value: string): boolean {
  const match = CLEAN_SCOPE_URL.exec(value);
  if (match === null) return false;
  const host = match[1] ?? "";
  if (host.length > MAX_DNS_HOST) return false;
  const repoPath = match[2] ?? "";
  if (repoPath.endsWith(".git")) return false;
  return !repoPath
    .split("/")
    .some((segment) => segment === "." || segment === ".." || ROUTE_WORD.test(segment));
}

/** True when `value` is an exact, untruncated stored flattened PR/issue label. */
export function isStoredFlatLabel(value: string): boolean {
  if (value.length > MAX_FLAT_LABEL) return false;
  const match = STORED_FLAT_LABEL.exec(value);
  if (match === null) return false;
  const host = match[1] ?? "";
  if (host.length > MAX_DNS_HOST) return false;
  const repoSlug = match[2] ?? "";
  if (repoSlug.endsWith(".git")) return false;
  if (repoSlug.split("-").some((part) => part === "." || part === "..")) return false;
  return !FLAT_ROUTE_WORD.test(repoSlug);
}

/** True when a `--ref` URL or malformed web scheme must defer to Python argparse for `command`. */
export const refUrlNeedsArgparse = (command: string, value: string): boolean => {
  if (command === "review-round") return false;
  if (value.includes("://")) return !(command === "scope" && isCleanScopeRefUrl(value));
  return command === "scope" && isFlatRef(value) && !isStoredFlatLabel(value) && !FLAT.test(value);
};
