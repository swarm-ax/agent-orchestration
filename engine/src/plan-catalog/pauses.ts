import { pythonRegex } from "../parity/regex.ts";
import type { PlanItem } from "./crdt.ts";
import type { NormalizedRef } from "./queries.ts";

export type PlanPauses = {
  planPaused: boolean;
  items: string[];
  refs: string[];
};

const fenceLine = pythonRegex("^ {0,3}(`{3,}|~{3,})(.*)$");
const currentHeading = pythonRegex(
  String.raw`^##[ \t]+Current state(?:\s*\([^)]*\))?:?(?:[ \t]+#+)?[ \t]*$`,
  "i",
);
const sectionHeading = pythonRegex(String.raw`^#{1,2}[ \t]`);
const planHeading = pythonRegex(String.raw`^(#{1,6})\s+(.*?)\s*#*\s*$`);
const planField = pythonRegex(
  String.raw`^\s*(?:[-*]\s+)?(?:\*\*)?([a-z][a-z /_-]*?)(?:\*\*)?\s*:\s*(?:\*\*)?(.*)$`,
  "i",
);
const listBullet = pythonRegex(String.raw`^\s*[-*]\s+(.+)$`);
const forgeRepoPattern = pythonRegex(String.raw`^[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+$`, "i");
const githubUrlRepo = pythonRegex(
  String.raw`https://github\.com/([a-z0-9][a-z0-9-]*/[a-z0-9_.-]+)(?![\w.-])`,
  "i",
);
const githubShorthandPrefix = pythonRegex(
  String.raw`(?<![\w./:@-])github\.com/(?=[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+#[0-9])`,
  "i",
);
const qualifiedNumberInText = pythonRegex(
  String.raw`(?<![\w./-])([a-z0-9][a-z0-9-]*/[a-z0-9_.-]+)\s*#[0-9]+`,
  "i",
);
const markdownForgeLink = pythonRegex(
  String.raw`\[[^\]\n]*\]\((https://github\.com/[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+/(?:issues|pull)/[0-9]+[^\s()]*)\)`,
  "i",
);

function replaceMarkdownLinks(text: string): string {
  let out = text;
  for (
    let match = markdownForgeLink.exec(out);
    match !== null && match[1] !== undefined;
    match = markdownForgeLink.exec(out)
  ) {
    out = out.slice(0, match.index) + match[1] + out.slice(match.index + match[0].length);
  }
  return out;
}

function validForgeRepo(value: string): string | undefined {
  if (!forgeRepoPattern.test(value)) return undefined;
  const repoName = value.split("/")[1];
  return repoName !== "." && repoName !== ".." ? value.toLowerCase() : undefined;
}

const repoAliases = new Set(["repo", "forge repo", "repository"]);
const pauseMarkerPrefix = "<!-- orch:paused ";
const pauseMarkerSuffix = " -->";

function splitLines(text: string): string[] {
  return text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function visibleLines(lines: readonly string[]): string[] {
  let fence = "";
  return lines.map((line) => {
    const marker = fenceLine.exec(line);
    if (fence) {
      if (
        marker?.[1] !== undefined &&
        marker[1][0] === fence[0] &&
        marker[1].length >= fence.length &&
        (marker[2]?.trim() ?? "") === ""
      ) {
        fence = "";
      }
      return "";
    }
    if (marker?.[1] !== undefined) {
      fence = marker[1];
      return "";
    }
    return line;
  });
}

function currentStateRange(visible: readonly string[]): [number, number] | undefined {
  const start = visible.findIndex((line) => currentHeading.test(line));
  if (start === -1) return undefined;
  const next = visible.findIndex((line, index) => index > start && sectionHeading.test(line));
  return [start, next === -1 ? visible.length : next];
}

function stripGithubShorthand(text: string): string {
  let out = text;
  for (
    let match = githubShorthandPrefix.exec(out);
    match !== null;
    match = githubShorthandPrefix.exec(out)
  ) {
    out = out.slice(0, match.index) + out.slice(match.index + match[0].length);
  }
  return out;
}

function collectMatches(text: string, pattern: RegExp, repos: Set<string>): void {
  let remainder = text;
  for (
    let match = pattern.exec(remainder);
    match !== null && match[1] !== undefined;
    match = pattern.exec(remainder)
  ) {
    repos.add(match[1].toLowerCase());
    remainder = remainder.slice(match.index + match[0].length);
  }
}

function trimBackticks(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "`") start += 1;
  while (end > start && value[end - 1] === "`") end -= 1;
  return value.slice(start, end);
}

function scanRepoValues(scan: readonly string[]): string[] {
  const values: string[] = [];
  let inRepoSection = false;
  let indent = -1;
  let listIndent: number | undefined;

  for (const line of scan) {
    const heading = planHeading.exec(line);
    if (heading?.[2] !== undefined) {
      inRepoSection = repoAliases.has(heading[2].toLowerCase());
      indent = -1;
      listIndent = undefined;
      continue;
    }
    const depth = line.length - line.trimStart().length;
    const field = planField.exec(line);
    if (field?.[1] !== undefined && repoAliases.has(field[1].toLowerCase())) {
      inRepoSection = true;
      indent = depth;
      listIndent = undefined;
      const value = field[2]?.trim() ?? "";
      if (value.length > 0) values.push(value);
    } else if (inRepoSection && depth > indent) {
      const bullet = listBullet.exec(line);
      if (bullet?.[1] !== undefined) {
        listIndent ??= depth;
        if (depth === listIndent) values.push(bullet[1].trim());
      }
    } else if (line.trim().length > 0 && depth <= indent) {
      inRepoSection = false;
    }
  }
  return values;
}

export function extractPlanRepo(text: string): string | undefined {
  const visible = visibleLines(splitLines(text));
  const span = currentStateRange(visible);
  const values = scanRepoValues(span ? visible.slice(0, span[1]) : visible);
  if (values.length === 0) return undefined;
  const last = trimBackticks(values[values.length - 1] ?? "");
  return validForgeRepo(last);
}

export function inferPauseRepo(text: string, explicitRepo?: string): string | undefined {
  if (explicitRepo !== undefined) return explicitRepo;
  const rawContent = visibleLines(splitLines(text))
    .filter((line) => !line.startsWith(pauseMarkerPrefix))
    .join("\n");
  const repos = new Set<string>();
  collectMatches(rawContent, githubUrlRepo, repos);
  collectMatches(
    stripGithubShorthand(replaceMarkdownLinks(rawContent)),
    qualifiedNumberInText,
    repos,
  );
  return repos.size === 1 ? [...repos][0] : undefined;
}

const indentedHeadingLine = pythonRegex(String.raw`^ {1,3}(#{1,2}[ \t].*)$`);

export function blankIndentedHeadings(text: string): string {
  const lines = text.split("\n");
  return lines.map((line) => (indentedHeadingLine.test(line) ? "" : line)).join("\n");
}

export function extractPlanPauses(text: string): PlanPauses {
  const visible = visibleLines(splitLines(text));
  const span = currentStateRange(visible);
  if (!span) throw new Error("Add a Current state heading at column 0");
  const markers = visible
    .slice(span[0] + 1, span[1])
    .map((line) => line.trimEnd())
    .filter((line) => line.startsWith(pauseMarkerPrefix));
  if (markers.length === 0) return { planPaused: false, items: [], refs: [] };
  if (markers.length > 1) throw new Error("Multiple orch:paused markers in Current state");
  const line = markers[0] ?? "";
  if (!line.endsWith(pauseMarkerSuffix)) throw new Error("Malformed orch:paused marker");
  const raw = JSON.parse(
    line.slice(pauseMarkerPrefix.length, -pauseMarkerSuffix.length),
  ) as unknown;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Malformed orch:paused payload");
  }
  let planPaused = false;
  const items: string[] = [];
  const refs: string[] = [];
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "string") throw new Error("Malformed orch:paused reason");
    if (key === "plan") planPaused = true;
    else if (key.startsWith("item ")) items.push(key.slice(5));
    else if (key.startsWith("ref ")) refs.push(key.slice(4));
    else throw new Error("Malformed orch:paused key");
  }
  return { planPaused, items, refs };
}

function normalizePauseRefText(raw: string): string {
  return stripGithubShorthand(raw.trim());
}

export function isItemPaused(
  id: string,
  item: PlanItem,
  pauses: PlanPauses | undefined,
  pauseRepo: string | undefined,
  extractRefs: (value: string) => NormalizedRef[],
  normalizeRef: (value: string) => NormalizedRef | undefined,
  refsMatch: (query: NormalizedRef, candidate: NormalizedRef, defaultRepo?: string) => boolean,
): boolean {
  if (!pauses) return false;
  if (pauses.planPaused) return true;
  if (pauses.items.includes(id)) return true;
  if (pauses.refs.length === 0) return false;
  const rawCell = item.fields.prIssue?.value.trim() ?? "";
  const itemRefs = extractRefs(normalizePauseRefText(rawCell));
  return pauses.refs.some((pauseRef) => {
    const normalized = normalizeRef(normalizePauseRefText(pauseRef));
    if (normalized === undefined) return false;
    if (normalized.kind === "literal" && normalized.value === id.toLowerCase()) return true;
    if (pauseRepo === undefined && normalized.kind === "number") {
      return itemRefs.some(
        (candidate) => candidate.kind === "number" && candidate.number === normalized.number,
      );
    }
    return itemRefs.some((candidate) => refsMatch(normalized, candidate, pauseRepo));
  });
}
