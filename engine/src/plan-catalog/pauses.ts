import { pythonRegex } from "../parity/regex.ts";
import type { PlanState } from "./crdt.ts";
import { extractPlanRepo, scanFieldValues, trimNoBom } from "./queries.ts";
import { stripUrlCredentials } from "./ref-credentials.ts";
export { stripUrlCredentials };
import { isSpace } from "./ref-scan.ts";

const marker = "<!-- orch:paused ";
const markerEnd = " -->";
const repo = String.raw`[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+`;
const forgeRepoRe = pythonRegex(String.raw`^${repo}\Z`, "i");
const digits = pythonRegex(String.raw`^[0-9]+\Z`);
const ownerThreadAliases = new Set(["owner thread"]);
const newline = pythonRegex(String.raw`\r\n|\r|\n`);
const fenceOpen = pythonRegex("^\\s{0,3}(`{3,}|~{3,})", "u");
const heading = pythonRegex(String.raw`^(#{1,6})\s+(.*?)\s*#*\s*$`, "u");
const currentState = pythonRegex(String.raw`^current state(?:\s*\(.*\))?:?\Z`);
const separator = pythonRegex(String.raw`[,\s]+`, "u");
const bareNumber = pythonRegex(String.raw`^#[0-9]+\Z`);
const githubUrl = pythonRegex(String.raw`https://github\.com/(${repo})(?![\w.-])`, "iu");
const shorthandRe = pythonRegex(String.raw`github\.com/(?=${repo}#[0-9])`, "iu");
const shorthandBefore = pythonRegex(String.raw`^[\w./:@-]$`, "u");
const forgeBefore = pythonRegex(String.raw`^[\w./-]$`, "u");
const forgeRef = pythonRegex(
  String.raw`(?:https://github\.com/(?P<url>${repo})/(?:issues|pull)/|(?:(?P<repo>${repo})\s*)?#)` +
    String.raw`(?P<first>[0-9]+)(?:\s*[-–—]\s*#?(?P<last>[0-9]+))?`,
  "iu",
);
// forgeRef capture positions (url, repo, first, last); native builds cannot lower `.groups`.
const REPO = 2;
const LAST = 4;
const markdownLink = pythonRegex(
  String.raw`\[[^\]\n]*\]\((https://github\.com/${repo}/(?:issues|pull)/[0-9]+[^\s()]*)\)`,
  "iu",
);

type Records = Record<string, string>;

type Hit = { start: number; end: number; m: RegExpExecArray };

/** The code point that ends at `end`, as `Array.from(text.slice(0, end)).at(-1)` reads it, in constant time. */
function previousCodePoint(text: string, end: number): string | undefined {
  if (end === 0) return undefined;
  const low = text.charCodeAt(end - 1);
  const high = end > 1 ? text.charCodeAt(end - 2) : 0;
  const pair = low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff;
  return text.slice(pair ? end - 2 : end - 1, end);
}

/** Python `finditer` for a pattern whose leading lookbehind is passed as `before`, since pythonRegex has no global flag. */
function scan(pattern: RegExp, text: string, before?: RegExp): Hit[] {
  const hits: Hit[] = [];
  for (let pos = 0; pos <= text.length;) {
    const m = pattern.exec(text.slice(pos));
    if (m === null) break;
    const start = pos + m.index;
    const previous = previousCodePoint(text, start);
    if (before !== undefined && previous !== undefined && before.test(previous)) {
      pos = start + 1;
    } else {
      hits.push({ start, end: start + m[0].length, m });
      pos = Math.max(start + m[0].length, start + 1);
    }
  }
  return hits;
}

function replaceHits(text: string, hits: Hit[], replacement: (hit: Hit) => string): string {
  let out = "";
  let pos = 0;
  for (const hit of hits) {
    out += text.slice(pos, hit.start) + replacement(hit);
    pos = hit.end;
  }
  return out + text.slice(pos);
}

function unfenced(lines: string[]): string[] {
  let fence = "";
  return lines.map((line) => {
    const open = fenceOpen.exec(line)?.[1];
    if (fence !== "") {
      const closes =
        open !== undefined &&
        open[0] === fence[0] &&
        open.length >= fence.length &&
        trimNoBom(trimNoBom(line).slice(open.length)) === "";
      if (closes) fence = "";
      return "";
    }
    if (open === undefined) return line;
    fence = open;
    return "";
  });
}

function currentSpan(plain: string[]): [number, number] | undefined {
  for (const [start, line] of plain.entries()) {
    const found = heading.exec(line);
    const level = found?.[1]?.length ?? 0;
    if (level === 0 || !currentState.test((found?.[2] ?? "").toLowerCase())) continue;
    const next = plain.findIndex(
      (other, i) => i > start && (heading.exec(other)?.[1]?.length ?? 7) <= level,
    );
    return [start, next === -1 ? plain.length : next];
  }
  return undefined;
}

function rstrip(value: string): string {
  let end = value.length;
  while (end > 0 && isSpace(value[end - 1] ?? "")) end -= 1;
  return value.slice(0, end);
}

function readRecords(plain: string[], span: [number, number]): Records {
  const lines = plain.slice(span[0] + 1, span[1]).map(rstrip);
  const found = lines.filter((line) => line.startsWith(marker));
  if (found.length === 0) return {};
  const fail = () => new Error("Invalid pause state: repair the plan's orch:paused record");
  const line = found[0] ?? "";
  if (found.length > 1 || !line.endsWith(markerEnd)) throw fail();
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.slice(marker.length, line.length - markerEnd.length));
  } catch {
    throw fail();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw fail();
  const entries = Object.entries(parsed);
  const valid = entries.every(
    ([key, reason]) =>
      (key === "plan" || key.startsWith("item ") || key.startsWith("ref ")) &&
      typeof reason === "string",
  );
  if (!valid) throw fail();
  return Object.fromEntries<string>(entries as [string, string][]);
}

/** `_forge_matches`: markdown links read as their targets, then every ref. */
export function forgeMatches(text: string): { text: string; hits: Hit[] } {
  const linked = replaceHits(text, scan(markdownLink, text), (hit) => hit.m[1] ?? "");
  return { text: linked, hits: scan(forgeRef, linked, forgeBefore) };
}

function shorthand(text: string): string {
  return replaceHits(text, scan(shorthandRe, text, shorthandBefore), () => "");
}

function canonical(hit: Hit, fallback: string | undefined): string {
  const [, url, name, first] = hit.m;
  return `${(url ?? name ?? fallback ?? "").toLowerCase()}#${first ?? ""}`;
}

function stripTicks(value: string): string {
  let a = 0;
  let b = value.length;
  while (a < b && value[a] === "`") a += 1;
  while (b > a && value[b - 1] === "`") b -= 1;
  return value.slice(a, b);
}

function forgeRepo(value: string): string | undefined {
  if (!forgeRepoRe.test(value)) return undefined;
  const second = value.split("/")[1];
  return second !== "." && second !== ".." ? value.toLowerCase() : undefined;
}

export function pauseRepoOf(
  plain: readonly string[],
  span: readonly [number, number] | undefined,
): string | undefined {
  if (span !== undefined) {
    const raw = scanFieldValues(plain.slice(0, span[1])).at(-1);
    const explicit = raw === undefined ? undefined : forgeRepo(stripTicks(raw));
    if (explicit !== undefined) return explicit;
  }
  const content = plain.filter((line) => !line.startsWith(marker)).join("\n");
  const repos = new Set(scan(githubUrl, content).map((hit) => (hit.m[1] ?? "").toLowerCase()));
  for (const { m } of forgeMatches(shorthand(content)).hits) {
    if (m[REPO] !== undefined) repos.add(m[REPO].toLowerCase());
  }
  return repos.size === 1 ? [...repos][0] : undefined;
}

export function ownerThreadOf(
  plain: readonly string[],
  span: readonly [number, number],
): string | undefined {
  const values = scanFieldValues(plain.slice(0, span[1]), ownerThreadAliases).map(stripTicks);
  if (values.length !== 1) return undefined;
  const only = values[0] ?? "";
  return only === "" || only === "<owning-thread-id>" ? undefined : only;
}

function pauseRepo(plain: string[], text: string): string | undefined {
  const planRepo = extractPlanRepo(text);
  if (planRepo !== undefined) return planRepo;
  return pauseRepoOf(plain, undefined);
}

export function refKey(value: string, inferred: string | undefined): string {
  let text = trimNoBom(value);
  try {
    text = stripUrlCredentials(text);
  } catch {
    return text;
  }
  const short = shorthand(text);
  const [hit, ...more] = forgeMatches(short).hits;
  const whole = hit?.start === 0 && hit.end === short.length;
  return hit !== undefined && more.length === 0 && hit.m[LAST] === undefined && whole
    ? canonical(hit, inferred)
    : text;
}

/** True when `query` is a bare `#<digits>` ref that `sameRef` matches against any valid repo. */
export function isBareRefNumber(query: string): boolean {
  return query.startsWith("#") && digits.test(query.slice(1));
}

/** If `candidate` is `<valid forgeRepo>#<digits>`, returns `#<digits>` for `sameRef` indexing. */
export function forgeRefNumber(candidate: string): string | undefined {
  const at = candidate.indexOf("#");
  if (at < 0) return undefined;
  const repoName = candidate.slice(0, at);
  const number = candidate.slice(at + 1);
  return digits.test(number) && forgeRepo(repoName) !== undefined ? `#${number}` : undefined;
}

/** `_same_ref` without repository aliases (as `partition_paused_work` calls it). */
export function sameRef(query: string, candidate: string): boolean {
  if (query === candidate) return true;
  const qAt = query.indexOf("#");
  const cAt = candidate.indexOf("#");
  if (qAt < 0 || cAt < 0) return false;
  const scope = query.slice(0, qAt);
  const number = query.slice(qAt + 1);
  const repoName = candidate.slice(0, cAt);
  const other = candidate.slice(cAt + 1);
  return (
    number === other && digits.test(number) && forgeRepo(repoName) !== undefined && scope === ""
  );
}

export function labels(id: string, cell: string, inferred: string | undefined): Set<string> {
  const raw = trimNoBom(cell);
  const found = new Set([refKey(id, inferred)]);
  for (const label of [raw, ...raw.split(separator)]) {
    if (label !== "" && !bareNumber.test(label)) found.add(refKey(label, inferred));
  }
  for (const hit of forgeMatches(shorthand(raw)).hits) {
    if (hit.m[LAST] === undefined) found.add(canonical(hit, inferred));
  }
  return found;
}

/** The unfenced lines, Current state span and pause record keys of `read_pause_plan`; throws on a bad record. */
export function pauseView(text: string): {
  plain: string[];
  span: [number, number] | undefined;
  keys: string[];
} {
  const plain = unfenced(text.split(newline));
  const span = currentSpan(plain);
  const keys = span === undefined ? [] : Object.keys(readRecords(plain, span));
  return { plain, span, keys };
}

/**
 * Python `plan_hold(plan, ref=<item ID>)` for every row, reading the plan text as `orch_pause.py` does.
 * An item ID has no `#`, so the ref comparison is exact equality against the labels of the rows that carry that ID.
 */
export function itemPauseReasons(
  text: string,
  state: PlanState,
  order: readonly string[],
  declared?: string | null,
): Map<string, string> {
  const plain = unfenced(text.split(newline));
  const span = currentSpan(plain);
  const records = span === undefined ? {} : readRecords(plain, span);
  const keys = Object.keys(records);
  if (Object.hasOwn(records, "plan")) return new Map(order.map((id) => [id, records.plan ?? ""]));
  if (keys.length === 0) return new Map();
  const inferred =
    declared === undefined ? pauseRepo(plain, text) : (declared ?? pauseRepoOf(plain, undefined));
  const own = new Map(
    order.map((id) => [id, labels(id, state[id]?.fields.prIssue?.value ?? "", inferred)] as const),
  );
  const holders = new Map<string, string[]>();
  for (const [id, set] of Array.from(own))
    for (const label of set) holders.set(label, [...(holders.get(label) ?? []), id]);
  const refs = keys
    .filter((key) => key.startsWith("ref "))
    .map((key) => [key, refKey(key.slice(4), inferred)] as const);
  const reasons = new Map<string, string>();
  for (const id of order) {
    const matched = holders.get(refKey(id, inferred)) ?? [id];
    const item = matched.map((other) => "item " + other).find((key) => Object.hasOwn(records, key));
    const ref = refs.find(([, candidate]) =>
      matched.some((other) => own.get(other)?.has(candidate) === true),
    );
    const key = item ?? ref?.[0];
    if (key !== undefined) reasons.set(id, records[key] ?? "");
  }
  return reasons;
}

export function heldItems(text: string, state: PlanState, order: readonly string[]): Set<string> {
  return new Set(itemPauseReasons(text, state, order).keys());
}
