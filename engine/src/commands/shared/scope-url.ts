// Clean PR and issue URL validation for native `scope --ref <URL>`.
import { pythonRegex } from "../../parity/regex.ts";

// Lowercase RFC 1123 DNS host (1..63-char labels, alphabetic 2..63-char TLD, total <= 253 chars,
// no port/credentials/IP literal/`..`), 2+ clean repo segments, lowercase `pull` or `issues`
// route, positive integer item ID, and no trailing slash/query/fragment.
const CLEAN_SCOPE_URL = pythonRegex(
  String.raw`^https://((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})/((?:[A-Za-z0-9._-]+/)+[A-Za-z0-9._-]+)/(pull|issues)/([1-9][0-9]*)\Z`,
);
const ROUTE_WORD = pythonRegex(
  String.raw`^(?:pulls?|pull-requests|issues|merge_requests|-)\Z`,
  "i",
);
const MAX_DNS_HOST = 253;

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

/** True when a `--ref` URL must defer to Python argparse for `command`. */
export const refUrlNeedsArgparse = (command: string, value: string): boolean =>
  command !== "review-round" &&
  value.includes("://") &&
  !(command === "scope" && isCleanScopeRefUrl(value));
