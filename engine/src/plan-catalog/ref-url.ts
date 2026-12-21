import { pythonRegex } from "../parity/regex.ts";

export type DestStop = { end: number; depth: number };
export type ScannedLinkRef = { repo: string; number: string; raw: string };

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
const endBound = String.raw`(?![\p{L}\p{M}\p{N}_-]|(?!\s)\p{C}|[-–—]#?[0-9])`;
const validEndRe = pythonRegex(String.raw`^${endBound}`, "u");
const spaceCharRe = pythonRegex(String.raw`^\s$`, "u");
const preCharRe = pythonRegex(String.raw`^[\w./:@-]$`, "u");
const openToClose: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

export function isSpace(ch: string): boolean {
  if (ch.length !== 1) return false;
  const c = ch.charCodeAt(0);
  if (c <= 0x7f) return c === 32 || (c >= 9 && c <= 13) || (c >= 28 && c <= 31);
  return spaceCharRe.test(ch);
}

export function isValidRefEnd(text: string, end: number): boolean {
  if (end >= text.length || isSpace(text[end] ?? "")) return true;
  return validEndRe.test(text.slice(end, end + 6));
}

export function isPreCharAt(text: string, i: number): boolean {
  if (i <= 0) return false;
  const code = text.charCodeAt(i - 1);
  const ch = text[i - 1] ?? "";
  if (code <= 0x7f) return isAsciiAlnum(ch) || "_./:@-".includes(ch);
  const prev = code >= 0xdc00 && code <= 0xdfff && i >= 2 ? text.slice(i - 2, i) : ch;
  return preCharRe.test(prev);
}

function isAsciiAlpha(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

export function isAsciiDigit(ch: string): boolean {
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

export function precomputeBacktickRuns(text: string): Map<number, number[]> {
  const runs = new Map<number, number[]>();
  for (let i = 0; i < text.length;) {
    if (text[i] !== "`") {
      i += 1;
      continue;
    }
    const start = i;
    while (i < text.length && text[i] === "`") i += 1;
    const len = i - start;
    const list = runs.get(len);
    if (list !== undefined) list.push(start);
    else runs.set(len, [start]);
  }
  return runs;
}

export function skipCodeSpan(
  text: string,
  j: number,
  runs: Map<number, number[]> | undefined,
  cursor: Map<number, number>,
): { next: number; closed: boolean } {
  let runEnd = j;
  while (runEnd < text.length && text[runEnd] === "`") runEnd += 1;
  if (runs === undefined) return { next: runEnd, closed: false };
  const k = runEnd - j;
  const starts = runs.get(k);
  if (starts === undefined) return { next: runEnd, closed: false };
  let c = cursor.get(k) ?? 0;
  while (c < starts.length && (starts[c] ?? -1) < runEnd) c += 1;
  cursor.set(k, c);
  const close = starts[c];
  return close !== undefined ? { next: close + k, closed: true } : { next: runEnd, closed: false };
}

export function precomputeNextNonWs(text: string): Int32Array {
  const n = text.length;
  const nxt = new Int32Array(n + 1);
  let cur = n;
  nxt[n] = n;
  for (let i = n - 1; i >= 0; i -= 1) {
    if (!isSpace(text[i] ?? "")) cur = i;
    nxt[i] = cur;
  }
  return nxt;
}

function scanNonSpaceRun(
  text: string,
  start: number,
  parenDest: Map<number, DestStop>,
  runDest: Map<number, DestStop>,
): number {
  let j = start;
  const pstack: number[] = [];
  let runStop: DestStop | undefined;
  while (j < text.length && !isSpace(text[j] ?? "")) {
    const ch = text[j] ?? "";
    if (ch === "\\" && j + 1 < text.length) {
      j += 2;
      continue;
    }
    if (ch === "(") {
      pstack.push(j);
    } else if (ch === ")") {
      const openIdx = pstack.pop();
      if (openIdx !== undefined) parenDest.set(openIdx, { end: j, depth: 0 });
      else runStop ??= { end: j, depth: 0 };
    }
    j += 1;
  }
  for (let m = 0; m < pstack.length; m += 1) {
    const openIdx = pstack[m];
    if (openIdx !== undefined) parenDest.set(openIdx, { end: j, depth: pstack.length - 1 - m });
  }
  runDest.set(start, runStop ?? { end: j, depth: pstack.length });
  return j;
}

export function precomputeBareDests(text: string): {
  parenDest: Map<number, DestStop>;
  runDest: Map<number, DestStop>;
} {
  const parenDest = new Map<number, DestStop>();
  const runDest = new Map<number, DestStop>();
  let j = 0;
  while (j < text.length) {
    j = isSpace(text[j] ?? "") ? j + 1 : scanNonSpaceRun(text, j, parenDest, runDest);
  }
  return { parenDest, runDest };
}

function isRepoChar(ch: string): boolean {
  return ch !== "" && (isAsciiAlnum(ch) || ch === "." || ch === "_" || ch === "-");
}

function matchRepoSpanAt(
  text: string,
  i: number,
): { repo: string; number: string; end: number; next: number; matched: boolean } {
  const n = text.length;
  let ownerEnd = i;
  while (ownerEnd < n && isRepoChar(text[ownerEnd] ?? "")) ownerEnd += 1;
  if (text[ownerEnd] !== "/")
    return { repo: "", number: "", end: i, next: ownerEnd, matched: false };
  const repoStart = ownerEnd + 1;
  let repoEnd = repoStart;
  while (repoEnd < n && isRepoChar(text[repoEnd] ?? "")) repoEnd += 1;
  if (repoEnd === repoStart)
    return { repo: "", number: "", end: i, next: repoStart, matched: false };
  let p = repoEnd;
  while (p < n && isSpace(text[p] ?? "")) p += 1;
  if (text[p] !== "#") return { repo: "", number: "", end: i, next: p, matched: false };
  const numStart = p + 1;
  let numEnd = numStart;
  while (numEnd < n && isAsciiDigit(text[numEnd] ?? "")) numEnd += 1;
  if (numEnd === numStart) return { repo: "", number: "", end: i, next: numStart, matched: false };
  return {
    repo: text.slice(i, repoEnd).toLowerCase(),
    number: text.slice(numStart, numEnd),
    end: numEnd,
    next: numEnd,
    matched: isValidRefEnd(text, numEnd),
  };
}

export function scanRepoSpans(text: string, out: ScannedLinkRef[]): string {
  const parts: string[] = [];
  let pos = 0;
  let i = 0;
  while (i < text.length) {
    if (!isRepoChar(text[i] ?? "") || isPreCharAt(text, i)) {
      i += 1;
      continue;
    }
    const hit = matchRepoSpanAt(text, i);
    if (hit.matched) {
      parts.push(text.slice(pos, i), ",");
      out.push({ repo: hit.repo, number: hit.number, raw: text.slice(i, hit.end) });
      pos = hit.end;
    }
    i = hit.next;
  }
  parts.push(text.slice(pos));
  return parts.join("");
}
