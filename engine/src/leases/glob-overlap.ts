// Sound, conservative overlap of two repo-relative path globs (path leases, #623 PR 1). The
// dialect is the one `globRegExp` (`commands/review/glob.ts`, `_glob_re` in orch_core.py) matches:
// `*` and `?` stay inside one directory, a whole-segment `**` crosses directories, a bare path or
// a trailing `/` means that file or directory and everything below it, `[abc]` is one character.
//
// `globsMayOverlap(a, b)` is false only when no path matches both globs. It is exact for `*`, `?`,
// literals and simple classes; every construct it cannot model (a `**` inside a segment, a class
// with ranges or negation, an invalid glob) is widened to "anything from here on", so it can claim
// an overlap that does not exist but never misses one.

import { hasGlobMagic } from "../commands/review/glob.ts";

type Item = { kind: "star" } | { kind: "chars"; chars: string | undefined };
type Token =
  | { kind: "segment"; items: Item[] }
  | { kind: "globstar" } // `**`: zero or more whole segments
  | { kind: "tail" }; // anything from here on, including part of a segment

const CLASS_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.";
const simpleClass = (inner: string): boolean =>
  inner !== "" && Array.from(inner).every((char) => CLASS_CHARS.includes(char));

/** Longer globs are not analysed (the search is quadratic): they are treated as overlapping. */
const MAX_GLOB_LENGTH = 1024;

/**
 * The glob as `globMatch` reads it, or `undefined` when it is not a clean repo-relative glob: empty,
 * absolute, negated, an empty or `.`/`..` segment (`a//b`, `./a`), a backslash or NUL, or too long.
 * Such a glob is never rewritten (that would change what it matches); callers treat it as
 * overlapping everything.
 */
export function normalizeGlob(glob: string): string | undefined {
  if (glob === "" || glob.length > MAX_GLOB_LENGTH || glob.startsWith("!")) return undefined;
  if (glob.includes("\\") || glob.includes("\0")) return undefined;
  const parts = glob.endsWith("/") ? glob.slice(0, -1).split("/") : glob.split("/");
  const clean = parts.every((part) => part !== "" && part !== "." && part !== "..");
  return clean ? glob : undefined;
}

function segmentItems(segment: string): Item[] | undefined {
  const chars = Array.from(segment);
  const items: Item[] = [];
  for (let at = 0; at < chars.length; at++) {
    const char = chars[at];
    const end = char === "[" ? chars.indexOf("]", at + 1) : -1;
    if (char === "*") items.push({ kind: "star" });
    else if (char === "?") items.push({ kind: "chars", chars: undefined });
    else if (end > at + 1) {
      const inner = chars.slice(at + 1, end).join("");
      if (!simpleClass(inner)) return undefined;
      items.push({ kind: "chars", chars: inner });
      at = end;
    } else items.push({ kind: "chars", chars: char });
  }
  return items;
}

function tokens(glob: string): Token[] | undefined {
  const normal = normalizeGlob(glob);
  if (normal === undefined) return undefined;
  const subtree = normal.endsWith("/") || !hasGlobMagic(normal);
  const out: Token[] = [];
  for (const segment of normal.split("/").filter((part) => part !== "")) {
    const items = segment === "**" ? undefined : segmentItems(segment);
    if (segment === "**") out.push({ kind: "globstar" });
    else if (segment.includes("**") || items === undefined) return [...out, { kind: "tail" }];
    else out.push({ kind: "segment", items });
  }
  return subtree ? [...out, { kind: "globstar" }] : out;
}

const sameChar = (a: string | undefined, b: string | undefined): boolean =>
  a === undefined || b === undefined || Array.from(a).some((char) => b.includes(char));

type Move = readonly [number, number];

/**
 * Can the two sequences be consumed together? `moves` lists, for the pair at the cursor, the steps
 * (items taken from the left, from the right) that keep a common match possible, or `true` when
 * everything that follows already overlaps. Each cursor pair is visited once.
 */
function reachable<T>(
  a: readonly T[],
  b: readonly T[],
  moves: (x: T | undefined, y: T | undefined) => readonly Move[] | true,
): boolean {
  const seen = new Set<number>();
  const pending: Move[] = [[0, 0]];
  for (let top = pending.pop(); top !== undefined; top = pending.pop()) {
    const [i, j] = top;
    const key = i * (b.length + 1) + j;
    if (seen.has(key)) continue;
    seen.add(key);
    if (i === a.length && j === b.length) return true;
    const next = moves(a[i], b[j]);
    if (next === true) return true;
    for (const [di, dj] of next) pending.push([i + di, j + dj]);
  }
  return false;
}

/** The steps for a wildcard `x` (star, globstar) against `y`: skip it, or let it eat one of `y`. */
function skipping(x: { kind: string } | undefined, y: unknown, kind: string): readonly Move[] {
  if (x?.kind !== kind) return [];
  return y === undefined
    ? [[1, 0]]
    : [
        [1, 0],
        [0, 1],
      ];
}

function itemMoves(x: Item | undefined, y: Item | undefined): readonly Move[] {
  const eaten = [...skipping(x, y, "star"), ...skipping(y, x, "star").map(flip)];
  const both = x?.kind === "chars" && y?.kind === "chars" && sameChar(x.chars, y.chars);
  return both ? [...eaten, [1, 1]] : eaten;
}

const flip = ([di, dj]: Move): Move => [dj, di];

/** Is there one segment string both patterns match? */
const segmentsMayOverlap = (p: Item[], q: Item[]): boolean => reachable(p, q, itemMoves);

function tokenMoves(x: Token | undefined, y: Token | undefined): readonly Move[] | true {
  if (x?.kind === "tail" || y?.kind === "tail") return true;
  const skips = [...skipping(x, y, "globstar"), ...skipping(y, x, "globstar").map(flip)];
  const same =
    x?.kind === "segment" && y?.kind === "segment" && segmentsMayOverlap(x.items, y.items);
  return same ? [...skips, [1, 1]] : skips;
}

const tokensMayOverlap = (a: Token[], b: Token[]): boolean => reachable(a, b, tokenMoves);

/** False only when no path matches both globs; an invalid glob overlaps everything. */
export function globsMayOverlap(a: string, b: string): boolean {
  const left = tokens(a);
  const right = tokens(b);
  return left === undefined || right === undefined || tokensMayOverlap(left, right);
}

/** The leading literal directories of a glob, the key for pruning a lookup; `[]` matches anything. */
export function staticPrefix(glob: string): string[] {
  const normal = normalizeGlob(glob);
  if (normal === undefined) return [];
  const parts = normal.split("/").filter((part) => part !== "");
  const wild = parts.findIndex((part) => hasGlobMagic(part));
  return wild === -1 ? parts : parts.slice(0, wild);
}

/** Two prefixes can match one path only when one is a directory prefix of the other. */
export function prefixesMayOverlap(a: readonly string[], b: readonly string[]): boolean {
  const shared = Math.min(a.length, b.length);
  return a.slice(0, shared).every((part, at) => part === b[at]);
}

/** The globs in `others` that may overlap `glob`, pruning by static prefix before the full test. */
export function overlapping(glob: string, others: readonly string[]): string[] {
  const prefix = staticPrefix(glob);
  return others.filter(
    (other) => prefixesMayOverlap(prefix, staticPrefix(other)) && globsMayOverlap(glob, other),
  );
}
