import { pythonRegex } from "../parity/regex.ts";

export type ParsedGitHubUrl =
  | { kind: "issue"; repo: string; number: string }
  | { kind: "repo_num"; repo: string; number: string }
  | { kind: "repo"; repo: string };

const ghIssuePathRe = pythonRegex(
  String.raw`^/([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)/(?:pull|issues)/([0-9]+)(?:/.*)?$`,
  "i",
);
const ghRepoPathRe = pythonRegex(String.raw`^/([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)$`);
const digitsRe = pythonRegex(String.raw`^[0-9]+$`);
const anySpaceRe = pythonRegex(String.raw`\s`, "u");
const openToClose: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

function isAsciiAlpha(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isAsciiDigit(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

export function isAsciiAlnum(ch: string): boolean {
  return isAsciiAlpha(ch) || isAsciiDigit(ch);
}

export function stripUrlPunct(raw: string): string {
  const bal: Record<string, number> = { ")": 0, "]": 0, "}": 0 };
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? "";
    const close = openToClose[ch];
    if (close !== undefined) bal[close] = (bal[close] ?? 0) - 1;
    else if (ch in bal) bal[ch] = (bal[ch] ?? 0) + 1;
  }
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1] ?? "";
    if (ch === ".") {
      let k = end;
      while (k > 0 && raw[k - 1] === ".") k -= 1;
      if (k > 0 && raw[k - 1] === "/") break;
      end = k;
    } else if (",;:>".includes(ch)) {
      end -= 1;
    } else if ((bal[ch] ?? 0) > 0) {
      bal[ch] = (bal[ch] ?? 0) - 1;
      end -= 1;
    } else break;
  }
  return raw.slice(0, end);
}

function rawAuthorityAndPath(
  candidate: string,
): { authority: string; rawPath: string } | undefined {
  const sep = candidate.indexOf("://");
  if (sep === -1) return undefined;
  const start = sep + 3;
  let end = start;
  while (end < candidate.length && !"/#?".includes(candidate[end] ?? "")) end += 1;
  let pathEnd = end;
  while (pathEnd < candidate.length && !"#?".includes(candidate[pathEnd] ?? "")) pathEnd += 1;
  return { authority: candidate.slice(start, end), rawPath: candidate.slice(end, pathEnd) };
}

function hasDotSegment(rawPath: string): boolean {
  return rawPath.split("/").some((seg) => {
    const norm = seg.toLowerCase().replaceAll("%2e", ".");
    return norm === "." || norm === "..";
  });
}

function parseGitHubPath(parsed: URL, rawUrl: string): ParsedGitHubUrl | undefined {
  const issue = ghIssuePathRe.exec(parsed.pathname);
  if (issue?.[1] !== undefined && issue[2] !== undefined) {
    return { kind: "issue", repo: issue[1].toLowerCase(), number: issue[2] };
  }
  const beforeHash = rawUrl.split("#")[0] ?? "";
  if (parsed.search !== "" || beforeHash.includes("?")) return undefined;
  const repoMatch = ghRepoPathRe.exec(parsed.pathname);
  if (repoMatch?.[1] === undefined) return undefined;
  const repo = repoMatch[1].toLowerCase();
  const fragment = parsed.hash.slice(1);
  if (!fragment && !rawUrl.includes("#")) return { kind: "repo", repo };
  return digitsRe.test(fragment) ? { kind: "repo_num", repo, number: fragment } : undefined;
}

function validRawAuthority(authority: string): boolean {
  if (authority.includes(":") || authority.includes("@") || authority.includes("%")) return false;
  const low = authority.toLowerCase();
  return low === "github.com" || low === "www.github.com";
}

export function parseGitHubUrl(
  rawUrl: string,
  allowSchemeless = false,
): ParsedGitHubUrl | undefined {
  if (!rawUrl || rawUrl.includes("\\") || anySpaceRe.test(rawUrl)) return undefined;
  const hasScheme = rawUrl.includes("://");
  if (!hasScheme && !allowSchemeless) return undefined;
  const candidate = hasScheme ? rawUrl : `https://${rawUrl}`;
  const rawParts = rawAuthorityAndPath(candidate);
  if (!rawParts || !validRawAuthority(rawParts.authority) || hasDotSegment(rawParts.rawPath)) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase();
  const okProtocol = parsed.protocol === "http:" || parsed.protocol === "https:";
  const okHost = host === "github.com" || host === "www.github.com";
  return okProtocol && okHost ? parseGitHubPath(parsed, rawUrl) : undefined;
}

function matchHostPortSlash(text: string, k: number, limit: number): number | undefined {
  let p = k;
  if (p < limit && text[p] === ":") {
    p += 1;
    const d0 = p;
    while (p < limit && isAsciiDigit(text[p] ?? "")) p += 1;
    if (p === d0) return undefined;
  }
  return p + 1 < limit && text[p] === "/" ? p : undefined;
}

function isHostChar(ch: string): boolean {
  return isAsciiAlnum(ch) || ch === "." || ch === "-" || ch === "+";
}

export function looksLikeUrlAt(
  text: string,
  i: number,
  limit: number,
): { ok: boolean; end: number } {
  const first = text[i];
  if (i >= limit || first === undefined || !isAsciiAlnum(first)) return { ok: false, end: i };
  let k = i;
  let hasPlus = false;
  let lastDot = -1;
  while (k < limit && isHostChar(text[k] ?? "")) {
    if (text[k] === "+") hasPlus = true;
    else if (text[k] === ".") lastDot = k;
    k += 1;
  }
  if (
    k + 3 < limit &&
    text.slice(k, k + 3) === "://" &&
    isAsciiAlpha(first) &&
    text[k + 3] !== "/"
  ) {
    return { ok: true, end: k };
  }
  if (!hasPlus && lastDot !== -1 && k - lastDot - 1 >= 2) {
    const tld = text.slice(lastDot + 1, k);
    const slash = tld.split("").every(isAsciiAlpha)
      ? matchHostPortSlash(text, k, limit)
      : undefined;
    if (slash !== undefined) return { ok: true, end: slash };
  }
  return { ok: false, end: k };
}
