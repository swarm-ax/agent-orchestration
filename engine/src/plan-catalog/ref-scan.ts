import {
  isAsciiAlnum,
  isAsciiDigit,
  isPreCharAt,
  isSpace,
  isValidRefEnd,
  looksLikeUrlAt,
  parseGitHubUrl,
  precomputeBacktickRuns,
  precomputeBareDests,
  precomputeNextNonWs,
  skipCodeSpan,
  stripUrlPunct,
} from "./ref-url.ts";
import type { DestStop, ScannedLinkRef } from "./ref-url.ts";

export {
  isSpace,
  looksLikeUrlAt,
  parseGitHubUrl,
  scanRepoSpans,
  stripUrlPunct,
} from "./ref-url.ts";
export type { ScannedLinkRef } from "./ref-url.ts";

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
  tickRuns: Map<number, number[]> | undefined;
  tickCursor: Map<number, number>;
  bracketTickCursor: Map<number, number>;
  bracketCachedFrom: number;
  bracketCachedPairs: Map<number, number>;
};

type LinkDest = {
  d0: number;
  d1: number;
  next: number;
  depth: number;
  ok: boolean;
  hadAngle: boolean;
};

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
    tickRuns: text.includes("`") ? precomputeBacktickRuns(text) : undefined,
    tickCursor: new Map<number, number>(),
    bracketTickCursor: new Map<number, number>(),
    bracketCachedFrom: n + 1,
    bracketCachedPairs: new Map<number, number>(),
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
  allowUnclosed = true,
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
  if (!allowUnclosed || !looksLikeUrlAt(text, d.d0, d.d1).ok) {
    return { end: start, dest: undefined, consumed: false };
  }
  if (p >= memo.noRparenFrom) return { end: n, dest: undefined, consumed: true };
  const closed = scanToCloseParen(text, p, d.depth);
  if (closed !== undefined) return { end: closed, dest: undefined, consumed: true };
  memo.noRparenFrom = Math.min(memo.noRparenFrom, p);
  return { end: n, dest: undefined, consumed: true };
}

function matchTrailingNum(
  text: string,
  offset: number,
  nextNonWs: Int32Array,
): { num: string; end: number } | undefined {
  const p = nextNonWs[offset] ?? text.length;
  if (p === offset || text[p] !== "#") return undefined;
  const d0 = p + 1;
  let d1 = d0;
  while (d1 < text.length && isAsciiDigit(text[d1] ?? "")) d1 += 1;
  if (d1 === d0) return undefined;
  return isValidRefEnd(text, d1) ? { num: text.slice(d0, d1), end: d1 } : undefined;
}

function consumeBareUrl(
  text: string,
  i: number,
  tokLimit: number,
  nextNonWs: Int32Array,
  out: ScannedLinkRef[],
): number {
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
    if (isValidRefEnd(text, tokEnd)) {
      out.push({ repo: parsed.repo, number: parsed.number, raw: tok });
    }
    return tokEnd;
  }
  const trailing = hadPunct ? undefined : matchTrailingNum(text, tokLimit, nextNonWs);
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

export function findCloseBracket(text: string, start: number, memo: ScanMemo): number | undefined {
  if (start >= memo.bracketCachedFrom) return memo.bracketCachedPairs.get(start);
  const n = text.length;
  const stack: number[] = [start];
  const pairs = new Map<number, number>();
  let j = start + 1;
  while (j < n) {
    const ch = text[j];
    if (ch === "\\") {
      j += 2;
      continue;
    }
    if (ch === "`" && memo.tickRuns !== undefined) {
      j = skipCodeSpan(text, j, memo.tickRuns, memo.bracketTickCursor).next;
      continue;
    }
    if (ch === "[") {
      stack.push(j);
    } else if (ch === "]") {
      const openIdx = stack.pop();
      if (stack.length === 0) return j;
      if (openIdx !== undefined) {
        pairs.set(openIdx, j);
        if (text[j + 1] === "(") {
          const link = scanMdLink(text, openIdx, j, memo, false);
          if (link.consumed && link.dest !== undefined) {
            j = link.end;
            continue;
          }
        }
      }
    }
    j += 1;
  }
  memo.bracketCachedFrom = start;
  memo.bracketCachedPairs = pairs;
  return undefined;
}

function tryConsumeBracketLink(
  text: string,
  i: number,
  memo: ScanMemo,
  out: ScannedLinkRef[],
): number | undefined {
  const closeB = text[i] === "[" ? findCloseBracket(text, i, memo) : undefined;
  if (closeB === undefined) return undefined;
  const nxt = text[closeB + 1];
  if (nxt === "(") {
    const link = scanMdLink(text, i, closeB, memo);
    if (link.consumed) {
      emitDestRef(link.dest, out);
      return link.end;
    }
  } else if (nxt === "[") {
    const closeB2 = findCloseBracket(text, closeB + 1, memo);
    if (closeB2 !== undefined) return closeB2 + 1;
  }
  return closeB + 1;
}

export function scanLinksAndUrls(text: string, out: ScannedLinkRef[]): string {
  const n = text.length;
  const memo = initScanMemo(text);
  const free: string[] = [];
  let i = 0;
  let curTokEnd = 0;
  let urlSkipUntil = 0;
  while (i < n) {
    const ch = text[i] ?? "";
    if (ch === "\\" && i + 1 < n && "\\[`".includes(text[i + 1] ?? "")) {
      free.push(text.slice(i, i + 2));
      i += 2;
      continue;
    }
    if (ch === "`" && memo.tickRuns !== undefined) {
      const span = skipCodeSpan(text, i, memo.tickRuns, memo.tickCursor);
      free.push(span.closed ? "," : text.slice(i, span.next));
      i = span.next;
      continue;
    }
    const linkEnd = tryConsumeBracketLink(text, i, memo, out);
    if (linkEnd !== undefined) {
      free.push(",");
      i = linkEnd;
      continue;
    }
    if (i >= urlSkipUntil && !isPreCharAt(text, i) && isAsciiAlnum(ch)) {
      if (curTokEnd <= i) curTokEnd = findTokenEnd(text, i);
      const probe = looksLikeUrlAt(text, i, curTokEnd);
      if (probe.ok) {
        free.push(",");
        i = consumeBareUrl(text, i, curTokEnd, memo.nextNonWs, out);
        continue;
      }
      urlSkipUntil = probe.end;
    }
    free.push(ch);
    i += 1;
  }
  return free.join("");
}
