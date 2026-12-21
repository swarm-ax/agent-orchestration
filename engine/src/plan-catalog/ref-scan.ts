import { pythonRegex } from "../parity/regex.ts";
import { isAsciiAlnum, looksLikeUrlAt, parseGitHubUrl, stripUrlPunct } from "./ref-url.ts";

export { looksLikeUrlAt, parseGitHubUrl, stripUrlPunct } from "./ref-url.ts";

export type ScannedLinkRef = { repo: string; number: string; raw: string };

type DestStop = { end: number; depth: number };
type TitleCacheEntry = { lo: number; hi: number; found: boolean };

type ScanMemo = {
  rangleLo: number;
  rangleHi: number;
  rangleFound: boolean;
  parenDest: Map<number, DestStop>;
  runDest: Map<number, DestStop>;
  nextNonWs: Int32Array;
  titleCache: Record<string, TitleCacheEntry>;
  noRparenFrom: number;
};

type LinkDest = {
  d0: number;
  d1: number;
  next: number;
  depth: number;
  ok: boolean;
  hadAngle: boolean;
};

const endBound = String.raw`(?![\p{L}\p{M}\p{N}_-]|(?!\s)\p{C}|[-–—]#?[0-9])`;
const validEndRe = pythonRegex(String.raw`^${endBound}`, "u");
const trailingNumRe = pythonRegex(String.raw`^\s+#([0-9]+)`, "u");
const spaceCharRe = pythonRegex(String.raw`^\s$`, "u");
const preCharRe = pythonRegex(String.raw`^[\w./:@-]$`, "u");

export function isSpace(ch: string): boolean {
  if (ch.length !== 1) return false;
  const c = ch.charCodeAt(0);
  if (c <= 0x7f) return c === 32 || (c >= 9 && c <= 13) || (c >= 28 && c <= 31);
  return spaceCharRe.test(ch);
}

export function matchBrackets(text: string): Map<number, number> {
  const pairs = new Map<number, number>();
  const stack: number[] = [];
  for (let j = 0; j < text.length; j += 1) {
    const ch = text[j];
    if (ch === "\\") {
      j += 1;
    } else if (ch === "[") {
      stack.push(j);
    } else if (ch === "]") {
      const open = stack.pop();
      if (open !== undefined) pairs.set(open, j);
    }
  }
  return pairs;
}

function precomputeNextNonWs(text: string): Int32Array {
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

function precomputeBareDests(text: string): {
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

export function initScanMemo(text: string): ScanMemo {
  const n = text.length;
  const { parenDest, runDest } = precomputeBareDests(text);
  const emptyEntry = (): TitleCacheEntry => ({ lo: n, hi: n, found: false });
  return {
    rangleLo: n,
    rangleHi: n,
    rangleFound: false,
    parenDest,
    runDest,
    nextNonWs: precomputeNextNonWs(text),
    titleCache: { ")": emptyEntry(), '"': emptyEntry(), "'": emptyEntry() },
    noRparenFrom: text.lastIndexOf(")") + 1,
  };
}

function readAngleDest(text: string, d0: number, memo: ScanMemo): LinkDest {
  if (d0 >= memo.rangleLo && d0 < memo.rangleHi) {
    return {
      d0,
      d1: memo.rangleHi,
      next: memo.rangleFound ? memo.rangleHi + 1 : memo.rangleHi,
      depth: 0,
      ok: memo.rangleFound,
      hadAngle: true,
    };
  }
  let p = d0;
  while (p < text.length && !">\n\r".includes(text[p] ?? "")) {
    p += text[p] === "\\" && p + 1 < text.length ? 2 : 1;
  }
  const found = p < text.length && text[p] === ">";
  memo.rangleLo = d0;
  memo.rangleHi = p;
  memo.rangleFound = found;
  return { d0, d1: p, next: found ? p + 1 : p, depth: 0, ok: found, hadAngle: true };
}

function readBareDest(text: string, openP: number, d0: number, memo: ScanMemo): LinkDest {
  if (d0 >= text.length) return { d0, d1: d0, next: d0, depth: 0, ok: true, hadAngle: false };
  const hit = d0 === openP + 1 ? memo.parenDest.get(openP) : memo.runDest.get(d0);
  const end = hit?.end ?? d0;
  return { d0, d1: end, next: end, depth: hit?.depth ?? 0, ok: true, hadAngle: false };
}

function skipLinkTitle(text: string, start: number, memo: ScanMemo): number {
  const delim = text[start];
  if (delim !== '"' && delim !== "'" && delim !== "(") return start;
  const endCh = delim === "(" ? ")" : delim;
  const cached = memo.titleCache[endCh];
  let p: number;
  let found: boolean;
  if (cached !== undefined && start + 1 >= cached.lo && start + 1 < cached.hi) {
    p = cached.hi;
    found = cached.found;
  } else {
    p = start + 1;
    while (p < text.length && text[p] !== endCh) {
      p += text[p] === "\\" && p + 1 < text.length ? 2 : 1;
    }
    found = p < text.length && text[p] === endCh;
    memo.titleCache[endCh] = { lo: start + 1, hi: p, found };
  }
  return found ? (memo.nextNonWs[p + 1] ?? text.length) : p;
}

function scanToCloseParen(text: string, start: number, initDepth: number): number | undefined {
  let depth = initDepth;
  for (let q = start; q < text.length; q += 1) {
    const ch = text[q];
    if (ch === "\\" && q + 1 < text.length) {
      q += 1;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      if (depth === 0) return q + 1;
      depth -= 1;
    }
  }
  return undefined;
}

export function scanMdLink(
  text: string,
  start: number,
  closeB: number,
  memo: ScanMemo,
): { end: number; dest: string | undefined; consumed: boolean } {
  const n = text.length;
  const openP = closeB + 1;
  const destStart = memo.nextNonWs[openP + 1] ?? n;
  const d =
    text[destStart] === "<"
      ? readAngleDest(text, destStart + 1, memo)
      : readBareDest(text, openP, destStart, memo);
  const afterWs = memo.nextNonWs[d.next] ?? n;
  const p =
    d.ok && (d.d1 > d.d0 || d.hadAngle) && afterWs > d.next
      ? skipLinkTitle(text, afterWs, memo)
      : afterWs;
  if (d.ok && p < n && text[p] === ")") {
    return { end: p + 1, dest: text.slice(d.d0, d.d1), consumed: true };
  }
  if (!looksLikeUrlAt(text, d.d0, d.d1).ok) {
    return { end: start, dest: undefined, consumed: false };
  }
  if (p >= memo.noRparenFrom) return { end: n, dest: undefined, consumed: true };
  const closed = scanToCloseParen(text, p, d.depth);
  if (closed !== undefined) return { end: closed, dest: undefined, consumed: true };
  memo.noRparenFrom = Math.min(memo.noRparenFrom, p);
  return { end: n, dest: undefined, consumed: true };
}

function matchTrailingNum(text: string, offset: number): { num: string; end: number } | undefined {
  const t = trailingNumRe.exec(text.slice(offset));
  if (t?.[1] === undefined) return undefined;
  const end = offset + t[0].length;
  return validEndRe.test(text.slice(end)) ? { num: t[1], end } : undefined;
}

function consumeBareUrl(text: string, i: number, tokLimit: number, out: ScannedLinkRef[]): number {
  const rawTok = text.slice(i, tokLimit);
  const tok = stripUrlPunct(rawTok);
  const tokEnd = i + tok.length;
  const hadPunct = tok.length < rawTok.length;
  const parsed = parseGitHubUrl(tok, true);
  if (parsed?.kind === "issue") {
    out.push({ repo: parsed.repo, number: parsed.number, raw: tok });
    return tokEnd;
  }
  if (parsed?.kind === "repo_num") {
    if (validEndRe.test(text.slice(tokEnd))) {
      out.push({ repo: parsed.repo, number: parsed.number, raw: tok });
    }
    return tokEnd;
  }
  const trailing = hadPunct ? undefined : matchTrailingNum(text, tokLimit);
  if (trailing !== undefined) {
    if (parsed?.kind === "repo") {
      out.push({ repo: parsed.repo, number: trailing.num, raw: text.slice(i, trailing.end) });
    }
    return trailing.end;
  }
  return hadPunct ? tokEnd : tokLimit;
}

function findTokenEnd(text: string, start: number): number {
  let end = start;
  while (end < text.length && !isSpace(text[end] ?? "") && !`<>`.includes(text[end] ?? "")) {
    end += 1;
  }
  return end;
}

function emitDestRef(dest: string | undefined, out: ScannedLinkRef[]): void {
  if (dest === undefined || dest.length === 0) return;
  const parsed = parseGitHubUrl(dest, false);
  if (parsed?.kind === "issue" || parsed?.kind === "repo_num") {
    out.push({ repo: parsed.repo, number: parsed.number, raw: dest });
  }
}

function tryConsumeBracketLink(
  text: string,
  i: number,
  brackets: Map<number, number>,
  memo: ScanMemo,
  out: ScannedLinkRef[],
): number | undefined {
  const closeB = text[i] === "[" ? brackets.get(i) : undefined;
  if (closeB === undefined) return undefined;
  const nxt = text[closeB + 1];
  if (nxt === "(") {
    const link = scanMdLink(text, i, closeB, memo);
    if (link.consumed) {
      emitDestRef(link.dest, out);
      return link.end;
    }
  } else if (nxt === "[") {
    const closeB2 = brackets.get(closeB + 1);
    if (closeB2 !== undefined) return closeB2 + 1;
  }
  return closeB + 1;
}

export function scanLinksAndUrls(text: string, out: ScannedLinkRef[]): string {
  const n = text.length;
  const brackets = matchBrackets(text);
  const memo = initScanMemo(text);
  const free: string[] = [];
  let i = 0;
  let curTokEnd = 0;
  let urlSkipUntil = 0;
  while (i < n) {
    const linkEnd = tryConsumeBracketLink(text, i, brackets, memo, out);
    if (linkEnd !== undefined) {
      free.push(" ");
      i = linkEnd;
      continue;
    }
    const ch = text[i] ?? "";
    if (i >= urlSkipUntil && (i === 0 || !preCharRe.test(text[i - 1] ?? "")) && isAsciiAlnum(ch)) {
      if (curTokEnd <= i) curTokEnd = findTokenEnd(text, i);
      const probe = looksLikeUrlAt(text, i, curTokEnd);
      if (probe.ok) {
        free.push(" ");
        i = consumeBareUrl(text, i, curTokEnd, out);
        continue;
      }
      urlSkipUntil = probe.end;
    }
    free.push(ch);
    i += 1;
  }
  return free.join("");
}
