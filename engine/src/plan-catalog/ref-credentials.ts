import { isIPv6 } from "node:net";

import { pythonRegex } from "../parity/regex.ts";
import { trimNoBom } from "./queries.ts";

const urlPrefix = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9+.-]*://`);
const ipvFuture = pythonRegex(String.raw`^v[a-fA-F0-9]+\..+\Z`);
const route = pythonRegex(
  String.raw`^/(.+)/(pulls?|pull-requests|issues|merge_requests)/([1-9][0-9]*)(?:/[^?#]*)?\Z`,
  "iu",
);
const querySeparator = pythonRegex(String.raw`(&|;(?=[^;&=]+=))`);
const netlocSeparator = pythonRegex(String.raw`[/#?@:]`, "g");
const credentialKeys = new Set([
  "access_token",
  "private_token",
  "x-amz-signature",
  "x-amz-credential",
  "x-amz-security-token",
]);

// Of the letters Python's casefold turns into ASCII, toLowerCase leaves these (it lowers `ẞ` to `ß`).
// Every other non-ASCII letter stays non-ASCII on both sides, so it never names a credential field.
const FOLDS: Readonly<Record<string, string>> = {
  "\u00df": "ss",
  "\u017f": "s",
  "\ufb00": "ff",
  "\ufb01": "fi",
  "\ufb02": "fl",
  "\ufb03": "ffi",
  "\ufb04": "ffl",
  "\ufb05": "st",
  "\ufb06": "st",
};
const unfolded = pythonRegex("[\u00df\u017f\ufb00-\ufb06]", "g");
/** `str.casefold` wherever it yields ASCII, which is all a credential key match needs. */
const casefold = (text: string): string =>
  text.toLowerCase().replace(unfolded, (letter) => FOLDS[letter] ?? letter);

/** `unquote_plus(key).casefold()`; a key that fails to decode holds `%` or U+FFFD there. */
function queryKey(key: string): string {
  const plus = key.replaceAll("+", " ");
  try {
    return casefold(decodeURIComponent(plus));
  } catch {
    return plus.toLowerCase();
  }
}

function publicQuery(marker: string, query: string, host: string): string {
  const parts = query.split(querySeparator);
  const kept: string[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const field = parts[i] ?? "";
    const equals = field.indexOf("=");
    const key = queryKey(equals === -1 ? field : field.slice(0, equals));
    const token = key === "token" && (host === "github.com" || host === "gitlab.com");
    if (equals !== -1 && (credentialKeys.has(key) || token)) continue;
    if (kept.length > 0) kept.push(parts[i - 1] ?? "");
    kept.push(field);
  }
  return kept.length > 0 ? marker + kept.join("") : "";
}

/** Python `urllib.parse._check_bracketed_netloc` for bracketed IPv6 / IPvFuture hosts. */
function checkBracketedNetloc(netloc: string): void {
  if (!netloc.includes("[") && !netloc.includes("]")) return;
  if (netloc.includes("[") !== netloc.includes("]")) throw new RangeError("Invalid IPv6 URL");
  const hostPort = netloc.slice(netloc.lastIndexOf("@") + 1);
  const open = hostPort.indexOf("[");
  if (open !== 0) throw new RangeError("Invalid IPv6 URL");
  const rest = hostPort.slice(1);
  const close = rest.indexOf("]");
  const hostname = close === -1 ? rest : rest.slice(0, close);
  const after = close === -1 ? "" : rest.slice(close + 1);
  if (after !== "" && !after.startsWith(":")) throw new RangeError("Invalid IPv6 URL");
  if (hostname.startsWith("v")) {
    if (!ipvFuture.test(hostname)) throw new RangeError("IPvFuture address is invalid");
    return;
  }
  const zoneIndex = hostname.indexOf("%");
  const bareHost =
    zoneIndex === -1
      ? hostname
      : zoneIndex + 1 < hostname.length && hostname.indexOf("%", zoneIndex + 1) === -1
        ? hostname.slice(0, zoneIndex)
        : hostname;
  if (!isIPv6(bareHost)) throw new RangeError("Invalid IPv6 address");
}

/** Python `strip_url_credentials`: keep a URL's identity without userinfo or credential query fields. */
export function stripUrlCredentials(ref: string): string {
  const value = trimNoBom(ref);
  const prefix = urlPrefix.exec(value)?.[0];
  if (prefix === undefined) return ref;
  const cleaned = value.replaceAll("\t", "").replaceAll("\r", "").replaceAll("\n", "");
  const scheme = cleaned.slice(0, cleaned.indexOf(":")).toLowerCase();
  const rest = cleaned.slice(cleaned.indexOf(":") + 3);
  const netEnd = rest.search(pythonRegex(String.raw`[/?#]`));
  const netloc = netEnd === -1 ? rest : rest.slice(0, netEnd);
  checkBracketedNetloc(netloc);
  // urllib rejects characters that become URL delimiters after NFKC normalization.
  const normalized = netloc.replace(netlocSeparator, "").normalize("NFKC");
  if (normalized.replace(netlocSeparator, "") !== normalized)
    throw new RangeError("Invalid normalized URL authority");
  const path = rest.slice(netloc.length).split("#")[0]?.split("?")[0] ?? "";
  const host = netloc.slice(netloc.lastIndexOf("@") + 1);
  const hostname = (
    host.includes("[") ? (host.split("[")[1]?.split("]")[0] ?? "") : (host.split(":")[0] ?? "")
  ).toLowerCase();
  const [beforeFragment = "", ...fragmentParts] = value.split("#");
  const fragment = fragmentParts.join("#");
  const fragmentMark = fragmentParts.length > 0 ? "#" : "";
  const [, ...queryParts] = beforeFragment.split("?");
  const query = queryParts.join("?");
  const queryMark = queryParts.length > 0 ? "?" : "";
  const routed = (scheme === "http" || scheme === "https") && route.test(path);
  const suffix = routed ? "" : publicQuery(queryMark, query, hostname) + fragmentMark + fragment;
  if (host === netloc && suffix === `${queryMark}${query}${fragmentMark}${fragment}`) return ref;
  return `${prefix}${host}${path}${suffix}`;
}

const scheme = String.raw`[A-Za-z][A-Za-z0-9+.-]*://`;
const refUrl = pythonRegex(
  String.raw`(?<=\()${scheme}(?:\([^()\s]*\)|[^()\s])+?(?=\))|${scheme}[^\s,;<>]+`,
  "g",
);
const count = (text: string, char: string): number => text.split(char).length - 1;

/**
 * Python `strip_ref_list_credentials`: clean each URL of a Ref cell and keep the labels,
 * separators and Markdown around it. A URL gives back its trailing dots and the closing
 * parentheses it does not open. `check` sees each URL before it is cleaned.
 */
export function stripRefListCredentials(refs: string, check: (url: string) => void): string {
  return refs.replace(refUrl, (value) => {
    let [end, closers] = [value.length, count(value, ")") - count(value, "(")];
    while (end > 0 && (value[end - 1] === "." || (value[end - 1] === ")" && closers > 0))) {
      if (value[end - 1] === ")") closers--;
      end--;
    }
    check(value.slice(0, end));
    return stripUrlCredentials(value.slice(0, end)) + value.slice(end);
  });
}
