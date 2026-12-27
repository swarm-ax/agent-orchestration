import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Oxlint's JS plugin API exposes no type information, so the names of the
// functions declared to return never are read from the text instead: every
// `name(...): never`, `const name = (...): never =>` and `name: (...) => never`.
// A parenthesis inside a default value or a string can hide a declaration; the
// regression test in guardrails.process.test.ts pins the names found in src.
const IGNORED = new Set(["return", "valueOf", "toJSON"]);

function matchBack(text: string, close: number, open: string, end: string): number {
  let depth = 0;
  for (let i = close; i >= 0; i -= 1) {
    if (text[i] === end) depth += 1;
    else if (text[i] === open) depth -= 1;
    if (depth === 0) return i;
  }
  return -1;
}

function skipSpaceBack(text: string, from: number): number {
  let i = from;
  while (i > 0 && /\s/u.test(text.charAt(i - 1))) i -= 1;
  return i;
}

function declaredName(text: string, open: number): [string, boolean] | undefined {
  let i = skipSpaceBack(text, open);
  if (text[i - 1] === ">" && text[i - 2] !== "=") {
    const generic = matchBack(text, i - 1, "<", ">");
    if (generic < 0) return undefined;
    i = skipSpaceBack(text, generic);
  }
  if (text[i - 1] === "=" || text[i - 1] === ":") {
    i = skipSpaceBack(text, i - 1);
    if (text[i - 1] === "?") i -= 1;
  }
  const name = /[\w$]+$/u.exec(text.slice(Math.max(0, i - 80), i))?.[0];
  if (name === undefined || IGNORED.has(name)) return undefined;
  const head = text.slice(Math.max(0, i - name.length - 12), i - name.length);
  return [name, !/\b(?:function|const|let|var)\s*$/u.test(head)];
}

/** `all` are the names a bare call can use; `members` are those declared as methods or properties. */
export type NeverNames = { all: Set<string>; members: Set<string> };

/** Names declared with return type never, or typed as a function returning never, in one source text. */
export function neverNames(text: string): NeverNames {
  const names: NeverNames = { all: new Set(), members: new Set() };
  for (const match of text.matchAll(/\bnever\b/gu)) {
    const before = skipSpaceBack(text, match.index);
    const marker = text.slice(Math.max(0, before - 2), before);
    const close = skipSpaceBack(text, marker.endsWith("=>") ? before - 2 : before - 1);
    if (!(marker.endsWith("=>") || marker.endsWith(":")) || text[close - 1] !== ")") continue;
    const open = matchBack(text, close - 1, "(", ")");
    const found = open < 0 ? undefined : declaredName(text, open);
    if (found === undefined) continue;
    names.all.add(found[0]);
    if (found[1]) names.members.add(found[0]);
  }
  return names;
}

/** Names declared never-returning in the production sources under a directory. */
export function sourceNeverNames(dir: string): NeverNames {
  const names: NeverNames = { all: new Set(), members: new Set() };
  for (const entry of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    if (!entry.endsWith(".ts") || entry.endsWith(".test.ts")) continue;
    const found = neverNames(readFileSync(join(dir, entry), "utf8"));
    for (const name of found.all) names.all.add(name);
    for (const name of found.members) names.members.add(name);
  }
  return names;
}
