import { pythonRegex } from "../parity/regex.ts";
import { isAsciiAlnum, looksLikeUrlAt, parseGitHubUrl, stripUrlPunct } from "./ref-url.ts";

export { looksLikeUrlAt, parseGitHubUrl, stripUrlPunct } from "./ref-url.ts";

export type ScannedLinkRef = { repo: string; number: string; raw: string };

type ScanMemo = {
  rangleLo: number;
  rangleHi: number;
  rangleFound: boolean;
  bareLo: number;
  bareHi: number;
  noEndFrom: Record<string, number>;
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

function isSpace(ch: string): boolean {
  return ch.length === 1 && spaceCharRe.test(ch);
}

export function matchBrackets(text: string): Map<number, number> {
  const brackets = new Map<number, number>();
  const stack: number[] = [];
  for (let j = 0; j < text.length; j += 1) {
    const ch = text[j];
    if (ch === "\\") {
      j += 1;
    } else if (ch === "[") {
      stack.push(j);
    } else if (ch === "]") {
      const open = stack.pop();
      if (open !== undefined) brackets.set(open, j);
    }
  }
  return brackets;
}

export function initScanMemo(text: string): ScanMemo {
  return {
    rangleLo: text.length,
    rangleHi: text.length,
    rangleFound: false,
    bareLo: text.length,
    bareHi: text.length,
    noEndFrom: {
      ")": text.lastIndexOf(")") + 1,
      '"': text.lastIndexOf('"') + 1,
      "'": text.lastIndexOf("'") + 1,
    },
  };
}

function skipSpaces(text: string, p: number): number {
  let i = p;
  while (i < text.length && isSpace(text[i] ?? "")) i += 1;
  return i;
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

function readBareDest(text: string, d0: number, memo: ScanMemo): LinkDest {
  if (d0 >= memo.bareLo && d0 < memo.bareHi) {
    return { d0, d1: memo.bareHi, next: memo.bareHi, depth: 0, ok: true, hadAngle: false };
  }
  let p = d0;
  let depth = 0;
  let sawRparen = false;
  while (p < text.length && !isSpace(text[p] ?? "")) {
    const ch = text[p] ?? "";
    if (ch === "\\" && p + 1 < text.length) {
      p += 2;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      sawRparen = true;
      if (depth === 0) break;
      depth -= 1;
    }
    p += 1;
  }
  if (!sawRparen) {
    memo.bareLo = d0;
    memo.bareHi = p;
  }
  return { d0, d1: p, next: p, depth, ok: true, hadAngle: false };
}

function skipLinkTitle(text: string, start: number, memo: ScanMemo): number {
  const delim = text[start];
  if (delim !== '"' && delim !== "'" && delim !== "(") return start;
  const endCh = delim === "(" ? ")" : delim;
  if (start + 1 >= (memo.noEndFrom[endCh] ?? text.length)) return text.length;
  let p = start + 1;
  while (p < text.length && text[p] !== endCh) {
    p += text[p] === "\\" && p + 1 < text.length ? 2 : 1;
  }
  if (p < text.length && text[p] === endCh) return skipSpaces(text, p + 1);
  memo.noEndFrom[endCh] = Math.min(memo.noEndFrom[endCh] ?? text.length, start + 1);
  return p;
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
  const destStart = skipSpaces(text, closeB + 2);
  const d =
    text[destStart] === "<"
      ? readAngleDest(text, destStart + 1, memo)
      : readBareDest(text, destStart, memo);
  const afterWs = skipSpaces(text, d.next);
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
  if (p >= (memo.noEndFrom[")"] ?? n)) return { end: n, dest: undefined, consumed: true };
  const closed = scanToCloseParen(text, p, d.depth);
  if (closed !== undefined) return { end: closed, dest: undefined, consumed: true };
  memo.noEndFrom[")"] = Math.min(memo.noEndFrom[")"] ?? n, p);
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
    if (!link.consumed) return undefined;
    if (link.dest !== undefined && link.dest.length > 0) {
      const parsed = parseGitHubUrl(link.dest, false);
      if (parsed?.kind === "issue" || parsed?.kind === "repo_num") {
        out.push({ repo: parsed.repo, number: parsed.number, raw: link.dest });
      }
    }
    return link.end;
  }
  if (nxt === "[") {
    const closeB2 = brackets.get(closeB + 1);
    return closeB2 !== undefined ? closeB2 + 1 : undefined;
  }
  return undefined;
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
