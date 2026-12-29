// `spelling`, `token`, `_safe` and `_spellings` of orch_gate_identity_sources.py. The Python
// patterns are ASCII, and the `u` flag folds U+017F and U+212A into `s` and `k` under `i`, so the
// case-insensitive ones spell both cases out instead.
import { pythonRegex } from "../../parity/regex.ts";
import { isPrintableText } from "../landing/forge/forge-text.ts";

type Shape = "web" | "candidate" | "transport" | "hash" | "pr" | "short" | "flattened" | "local";
type Spelling = {
  shape: Shape;
  route: string | undefined;
  parts: readonly string[];
};

const ROUTE = "pull-requests|pulls?|merge_requests|issues";
const ANY_CASE = ROUTE.replaceAll(
  pythonRegex("[a-z]", "g"),
  (letter) => `[${letter}${letter.toUpperCase()}]`,
);
const TAIL_SOURCE = String.raw`/(${ANY_CASE})/(?:[./]+)?([^/?#]+)`;
const TAIL = pythonRegex(TAIL_SOURCE);
const TAILS = pythonRegex(TAIL_SOURCE, "g");
const FLAT_SOURCE = String.raw`(?=-(${ANY_CASE})-)`;
const FLAT = pythonRegex(FLAT_SOURCE);
const FLATS = pythonRegex(FLAT_SOURCE, "g");
const FLAT_NAV = pythonRegex(
  String.raw`^([0-9]+)-(?:files|commits(?:-[a-fA-F0-9]+)?|changes|diffs|checks|overview)\Z`,
);
const TOKEN = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9_.:-]*\Z`);
const SHORT = pythonRegex(String.raw`^([Pp][Rr][-_ #]+)?([0-9]+)\Z`);
const NAV = pythonRegex(
  String.raw`^(?:/(?:files|commits|changes|diffs|checks|overview)(?:/[a-fA-F0-9]+)?)?/?\Z`,
);
const DIGITS = pythonRegex(String.raw`^[0-9]+\Z`);
const LEADING_ZEROS = pythonRegex("^0+");
const BARE_ROUTE = pythonRegex(String.raw`/(?:${ROUTE})/?$`);
const DRIVE = pythonRegex(String.raw`^[A-Za-z]:[/\\]`);
const UNSPELLED = pythonRegex(String.raw`^(?:[/~]|[A-Za-z]:[/\\]|\.)`);
const PUBLIC_MARK = pythonRegex("[@?/]");
const NONSPACE = pythonRegex("[^ ]");
const DOTS_AND_SLASHES = pythonRegex("^[./]+");
const TRAILING_SLASHES = pythonRegex(String.raw`[/\\]+\Z`);
const SEPARATOR = pythonRegex(String.raw`[/\\]`);

/** `_TAIL.search(text) or _FLAT.search(text)`. */
export const namesRoute = (text: string): boolean => TAIL.test(text) || FLAT.test(text);

export function token(text: string): string | undefined {
  if (!TOKEN.test(text)) return undefined;
  return DIGITS.test(text) ? text.replace(LEADING_ZEROS, "") || "0" : text;
}

/** `str.partition`: the text before the first `mark`, whether it was there, and the rest. */
function partition(text: string, mark: string): [string, boolean, string] {
  const at = text.indexOf(mark);
  return at < 0 ? [text, false, ""] : [text.slice(0, at), true, text.slice(at + mark.length)];
}

const found = (shape: Shape, route: string | undefined, parts: readonly string[]): Spelling => ({
  shape,
  route,
  parts,
});

function routed(raw: string, path: string, routes: readonly RegExpExecArray[]): Spelling {
  const match = routes.at(-1);
  if (match === undefined) throw new Error("no route tail");
  const before = path.slice(0, match.index);
  const prefix = before.endsWith("/-") ? before.slice(0, -2) : before;
  const repository = partition(prefix, "://")[2];
  const valid =
    routes.length === 1 &&
    (path.startsWith("https://") || path.startsWith("http://")) &&
    repository !== "" &&
    !repository
      .split("/")
      .some((segment) => segment === "" || segment === "." || segment === "..") &&
    NAV.test(path.slice(match.index + match[0].length)) &&
    match[0].split("/").length === 3 &&
    isPrintableText(raw) &&
    !path.includes("@");
  return found(
    valid ? "web" : "candidate",
    (match[1] ?? "").toLowerCase(),
    routes.map((each) => each[2] ?? ""),
  );
}

function matches(pattern: RegExp, text: string): RegExpExecArray[] {
  const all: RegExpExecArray[] = [];
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    all.push(match);
    if (match[0] === "") pattern.lastIndex = pattern.lastIndex + 1;
  }
  return all;
}

function flattened(path: string): Spelling | undefined {
  const flats = matches(FLATS, path);
  const flat = flats.at(-1);
  if (flat === undefined) return undefined;
  const route = flat[1] ?? "";
  const tail = path.slice(flat.index + route.length + 2);
  if (!TOKEN.test(tail)) return undefined;
  const nav = FLAT_NAV.exec(tail);
  return found("flattened", route.toLowerCase(), [nav?.[1] ?? tail]);
}

/** Read tails without URL parsing, even with malformed authority or path. */
export function spelling(raw: string): Spelling {
  const [head, marker, rest] = partition(raw, "#");
  const path = partition(head, "?")[0];
  const suffix = partition(rest, "?")[0];
  const routes = matches(TAILS, path);
  if (routes.length > 0) return routed(raw, path, routes);
  if (marker) {
    const shape = path.includes("://") || path.includes("@") ? "transport" : "hash";
    return found(shape, undefined, [suffix.replace(DOTS_AND_SLASHES, "")]);
  }
  const short = SHORT.exec(raw);
  if (short !== null)
    return found(short[1] === undefined ? "short" : "pr", undefined, [short[2] ?? ""]);
  const flat = flattened(path);
  if (flat !== undefined) return flat;
  if (raw.includes("://") || raw.includes("@") || raw.includes("?") || BARE_ROUTE.test(raw))
    return found("candidate", undefined, []);
  const isPath =
    ["/", "./", "../", "~", "\\"].some((start) => raw.startsWith(start)) || DRIVE.test(raw);
  if (!isPath) return found("local", undefined, [raw]);
  const segments = raw.replace(TRAILING_SLASHES, "").split(SEPARATOR);
  return found("local", undefined, [segments.at(-1) ?? ""]);
}

/** `_safe`: printable text that is not all spaces. */
export function safeText(value: unknown): value is string {
  return typeof value === "string" && NONSPACE.test(value) && isPrintableText(value);
}

/** `_spellings`: keep public spellings and bounded prefix witnesses in separate domains. */
export function addSpellings(
  keys: Set<string>,
  clean: (value: string) => string,
  text: string,
  { shape, parts }: Spelling,
  truncated: boolean,
): void {
  if (truncated) {
    if (safeText(text) && !PUBLIC_MARK.test(text)) keys.add("prefix:" + text);
    return;
  }
  let value: string;
  if (shape === "local") value = parts[0] ?? "";
  else if (shape === "web") value = partition(partition(text, "?")[0], "#")[0];
  else if (
    (shape === "short" || shape === "pr" || shape === "hash" || shape === "flattened") &&
    !UNSPELLED.test(text)
  )
    value = text;
  else return;
  if (!safeText(value) || value === "item" || value.includes("@") || value.includes("?")) return;
  keys.add("spelling:" + value);
  const projection = clean(value);
  if (projection.length === 64) keys.add("prefix:" + projection);
  else if (projection !== "item") keys.add("spelling:" + projection);
}
