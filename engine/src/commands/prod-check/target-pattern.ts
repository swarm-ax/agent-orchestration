import { pythonRegex } from "../../parity/regex.ts";
import { pyNormpath } from "../shared/paths.ts";

type Token = string | RegExp;

const hostDots = pythonRegex(String.raw`\.+\Z`);
const point = (char: string | undefined): number => char?.codePointAt(0) ?? -1;

function classEnd(glob: readonly string[], start: number): number {
  let first = start + 1;
  if (glob[first] === "!") first++;
  if (glob[first] === "]") first++;
  return glob.indexOf("]", first);
}

function rangeChunks(body: string[]): string[][] {
  const chunks: string[][] = [];
  let start = 0;
  // A range needs an endpoint on each side. A leading '!' isn't an endpoint.
  for (let at = body.indexOf("-", body[0] === "!" ? 2 : 1); at >= 0;) {
    if (at === body.length - 1) break;
    chunks.push(body.slice(start, at));
    start = at + 1;
    at = body.indexOf("-", at + 3);
  }
  chunks.push(body.slice(start));
  // fnmatch drops descending ranges, including their endpoints, from right to left.
  for (let at = chunks.length - 1; at > 0; at--) {
    const left = chunks[at - 1] ?? [];
    const right = chunks[at] ?? [];
    if (point(left.at(-1)) > point(right[0]))
      chunks.splice(at - 1, 2, [...left.slice(0, -1), ...right.slice(1)]);
  }
  return chunks;
}

function characterClass(body: string[]): RegExp {
  const chunks = rangeChunks(body);
  const negated = chunks[0]?.[0] === "!";
  if (negated) chunks[0]?.shift();
  const members = chunks
    .map((chunk) => chunk.map((char) => `\\u{${point(char).toString(16)}}`).join(""))
    .join("-");
  if (members === "") return negated ? pythonRegex(".", "s") : pythonRegex("(?!)");
  return pythonRegex(`[${negated ? "^" : ""}${members}]`);
}

function tokens(glob: string): Token[] {
  const chars = Array.from(glob);
  const lastClose = chars.lastIndexOf("]");
  const result: Token[] = [];
  for (let at = 0; at < chars.length; at++) {
    const char = chars[at] ?? "";
    const close = char === "[" && at < lastClose ? classEnd(chars, at) : -1;
    if (close < 0) {
      if (char !== "*" || result.at(-1) !== "*") result.push(char);
    } else {
      result.push(characterClass(chars.slice(at + 1, close)));
      at = close;
    }
  }
  return result;
}

function accepts(token: Token | undefined, char: string | undefined): boolean {
  if (typeof token !== "object") return token === "?" || token === char;
  return token.test(char ?? "");
}

/** fnmatchcase: both wildcards consume Unicode code points, including slashes. */
function matches(target: string, glob: string): boolean {
  const chars = Array.from(target);
  const rules = tokens(glob);
  let cursor = 0;
  let star = -1;
  let retry = 0;
  for (let at = 0; at < chars.length;) {
    const token = rules[cursor];
    if (token === "*") {
      star = cursor++;
      retry = at;
    } else if (accepts(token, chars[at])) {
      cursor++;
      at++;
    } else if (star >= 0) {
      cursor = star + 1;
      at = ++retry;
    } else return false;
  }
  while (rules[cursor] === "*") cursor++;
  return cursor === rules.length;
}

export function targetMatches(name: string, raw: string): boolean {
  const target = pyNormpath(name.replaceAll("\\", "/"));
  const glob = pyNormpath(raw.replaceAll("\\", "/"));
  if (glob.includes("/")) return matches(target, glob);
  if (target.includes("/")) return false;
  const host = (text: string) => text.replace(hostDots, "").toLowerCase();
  return matches(host(target), host(glob));
}
