import { lstrip, splitLines, strip } from "../../src/core/yaml.ts";
import { pythonRegex } from "../../src/parity/regex.ts";
import type { Git } from "./git.ts";

export type Bump = "patch" | "minor" | "major";
export type Fragment = { bump: Bump; lines: string[] };

const CHANGELOG = "skills/agent-orchestration/references/changelog.md";
export const ARCHIVE = "skills/agent-orchestration/references/changelog-archive-";
const LIMITS = "tools/lint-limits.json";
const NONE = "- No orchestrator-facing changes.";
const FRAGMENT = /^changes\/[a-z0-9][a-z0-9._-]*\.md$/u;
const FRONT = /^---\n[\s\S]*?\n---\n/u;
const BUMP = /^---\nbump: (patch|minor|major)[ \t]*\n---\n$/u;
const PLACEHOLDER = /^- (?:TODO\b|TBD\b|\.\.\.$)/iu;
const HEADING = pythonRegex(String.raw`^## (\d+\.\d+\.\d+)\s*$`, "m");
const SYNTAX = /[\\^$.*+?()[\]{}|/]/u;

function rstrip(text: string): string {
  const kept = strip(text);
  return kept === "" ? "" : text.slice(0, text.length - lstrip(text).length + kept.length);
}

function lineCount(text: string): number {
  return text.split("\n").length - 1 + (text !== "" && !text.endsWith("\n") ? 1 : 0);
}

function globClass(body: string): string {
  const negated = body.startsWith("!");
  const rest = (negated ? body.slice(1) : body).replaceAll("\\", "\\\\");
  const escaped = /^[\][]/u.test(rest) || (!negated && rest.startsWith("^")) ? `\\${rest}` : rest;
  return `[${negated ? "^" : ""}${escaped}]`;
}

function fnmatch(name: string, pattern: string): boolean {
  let source = "";
  for (let at = 0; at < pattern.length;) {
    const char = pattern[at++] ?? "";
    let end = at + (pattern[at] === "!" ? 1 : 0);
    end += pattern[end] === "]" ? 1 : 0;
    while (char === "[" && end < pattern.length && pattern[end] !== "]") end++;
    if (char === "[" && end < pattern.length) {
      source += globClass(pattern.slice(at, end));
      at = end + 1;
    } else if (char === "*" || char === "?") source += char === "*" ? "[\\s\\S]*" : "[\\s\\S]";
    else source += SYNTAX.test(char) ? `\\${char}` : char;
  }
  return new RegExp(`^(?:${source})$`, "u").test(name);
}

function limitFor(path: string, limits: Record<string, unknown>): number | undefined {
  const match = Object.entries(limits).find(([pattern]) => fnmatch(path, pattern));
  if (match === undefined || match[1] === null) return undefined;
  if (typeof match[1] !== "number") throw new Error(`${LIMITS}: ${match[0]} must be a number`);
  return match[1];
}

export function parseFragment(path: string, mode: string, text: string): Fragment {
  if (mode !== "100644") throw new Error(`${path}: use a regular, non-executable fragment file`);
  const normal = text.replaceAll("\r\n", "\n");
  const front = FRONT.exec(normal)?.[0] ?? "";
  const bump = BUMP.exec(front)?.[1] as Bump | undefined;
  const lines = splitLines(normal.slice(front.length))
    .filter((line) => strip(line) !== "")
    .map(rstrip);
  if (!FRAGMENT.test(path)) throw new Error(`${path}: use changes/<branch-slug>.md`);
  if (bump === undefined)
    throw new Error(`${path}: expected front matter with exactly one bump: patch|minor|major`);
  const invalid = (line: string) =>
    !line.startsWith("- ") || line.includes("<!--") || PLACEHOLDER.test(line);
  if (lines.length === 0 || lines.some(invalid))
    throw new Error(`${path}: write changelog bullets or ${NONE}`);
  return { bump, lines };
}

type Sources = { git: Git; stable: string; cut: string };

function rotate(
  { git, stable, cut }: Sources,
  previous: string,
  section: string,
  combined: string,
) {
  const parsed: unknown = JSON.parse(git(["show", `${cut}:${LIMITS}`]));
  const limits = (parsed as { limits?: unknown }).limits;
  if (typeof limits !== "object" || limits === null) throw new Error(`${LIMITS}: expected limits`);
  const limit = limitFor(CHANGELOG, limits as Record<string, unknown>);
  if (limit === undefined || lineCount(combined) <= limit) return { [CHANGELOG]: combined };
  if (lineCount(section) > limit)
    throw new Error(
      `${CHANGELOG}: shorten pending change fragments to fit the ${limit}-line limit`,
    );
  const latest = HEADING.exec(previous)?.[1];
  if (latest === undefined)
    throw new Error(`${CHANGELOG}: restore the previous version heading before releasing`);
  const archive = `${ARCHIVE}${latest}.md`;
  if ([stable, cut].some((commit) => git(["ls-tree", "--name-only", commit, "--", archive]) !== ""))
    throw new Error(`${archive} already exists; reconcile the changelog before releasing`);
  const bound = limitFor(archive, limits as Record<string, unknown>);
  if (bound !== undefined && lineCount(previous) > bound)
    throw new Error(`${archive}: split the previous changelog to fit the ${bound}-line limit`);
  return { [CHANGELOG]: section, [archive]: previous };
}

export function releaseChangelog(
  git: Git,
  stable: string,
  cut: string,
  version: string,
  fragments: Fragment[],
): Record<string, string> {
  const [mode = ""] = git(["ls-tree", stable, "--", CHANGELOG]).split(" ");
  if (mode !== "" && mode !== "100644")
    throw new Error(`${CHANGELOG}: expected a regular, non-executable changelog`);
  const previous =
    mode === "" ? "# Orchestrator changelog\n" : git(["show", `${stable}:${CHANGELOG}`]);
  const newline = previous.includes("\r\n") ? "\r\n" : "\n";
  const at = previous.indexOf(`${newline}## `);
  const [head, tail] = at < 0 ? [previous, ""] : [previous.slice(0, at), previous.slice(at)];
  if (pythonRegex(`^## ${version.replaceAll(".", "\\.")}[ \\t]*$`, "m").test(previous))
    throw new Error(`${CHANGELOG}: already has a section for v${version}`);
  const bullets = [...new Set(fragments.flatMap((fragment) => fragment.lines))];
  const kept = bullets.length > 1 ? bullets.filter((line) => line !== NONE) : bullets;
  const section = [rstrip(head), "", `## ${version}`, "", ...kept, ""].join(newline);
  return rotate({ git, stable, cut }, previous, section, section + tail);
}
