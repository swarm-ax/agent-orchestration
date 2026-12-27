// The diff budget of `orch.py scope`, matching scope_cmd and _report_scope in orch_scope.py, except
// that several merge bases fail instead of picking one. The CLI supplies task routing and receipt IO.
import type { GitResult } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { anyMatch, globRegExp } from "./glob.ts";
import { isCommitSha, mergeBases, reviewCommit } from "./refs.ts";
import type { Git } from "./refs.ts";
import { utf8Stdout } from "./risk-paths.ts";

export const MANIFEST_GLOBS: readonly string[] = (
  "package.json bun.lock* package-lock.json pnpm-lock.yaml yarn.lock pyproject.toml " +
  "requirements*.txt uv.lock go.mod go.sum Cargo.toml Cargo.lock Gemfile* composer.*"
).split(" ");
export const STRAY_GLOBS: readonly string[] = "*.orig *.rej *.log .DS_Store *.tmp *.bak".split(" ");
export const STRAY_DIRS: readonly string[] = ["scratch", "tmp"];
const TOP = 5; // flagged files shown in compact output; largest files named when over budget
const DIGITS = pythonRegex(String.raw`\A[0-9]+\Z`);
const FIX = "action: fix the --base or --repo argument and rerun scope";
const FETCH = "(run: git fetch origin; on a shallow clone run: git fetch --unshallow)";
const NO_GIT = ["error: git not found", "action: install git, then rerun scope"];
const NOT_REPO = ["error: not a git repository", "action: run scope inside the target repo"];
const CHOOSE = "action: rerun scope with --base set to one of: ";
const HEAD_ACTION =
  "action: pass --head with a full commit SHA available in the repository and rerun scope";
// fnmatchcase on a basename: these globs use only `*`, which never meets a `/` there.
const manifestPatterns = MANIFEST_GLOBS.map((glob) => globRegExp(glob, false));
const strayPatterns = STRAY_GLOBS.map((glob) => globRegExp(glob, false));
const failure = (text: string, action = FIX) => ({ code: 1, lines: [`error: ${text}`, action] });
const output = (result: GitResult) => strip(result.text) || "no output";

export interface ScopeRequest {
  base: string;
  /** A full commit SHA: inspect that committed range instead of the working tree. */
  head?: string | undefined;
  maxFiles?: number | undefined;
  maxLines?: number | undefined;
  expect: readonly string[];
  full: boolean;
}
/** `changed` maps each changed path to its changed lines; binary files count 0. */
export type ScopeReportInput = ScopeRequest & {
  mergeBase: string;
  changed: ReadonlyMap<string, number>;
};
export type ScopeOutcome = { code: number; lines: string[] };
/** Reads a repo-relative untracked file; a throw counts the file as 0 lines. */
export type ReadFile = (path: string) => Uint8Array;

// Python sorted() order: by code point, so astral characters follow every BMP character.
const rank = (unit: number) =>
  unit >= 0xe000 ? unit - 0x800 : unit >= 0xd800 ? unit + 0x2000 : unit;
function byCodePoint(left: string, right: string): number {
  for (let index = 0; index < Math.min(left.length, right.length); index++) {
    const diff = rank(left.charCodeAt(index)) - rank(right.charCodeAt(index));
    if (diff !== 0) return diff;
  }
  return left.length - right.length;
}
const sorted = (paths: Iterable<string>) => [...paths].sort(byCodePoint);
const basename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const parents = (path: string) => path.split("/").slice(0, -1);
// Python str.partition("\t"): the text before the first tab and the text after it.
function partition(text: string): [string, string] {
  const at = text.indexOf("\t");
  return at < 0 ? [text, ""] : [text.slice(0, at), text.slice(at + 1)];
}

/** `git diff --numstat -z -M` records: path to added + deleted lines (0 for binary files). */
export function parseNumstat(text: string): Map<string, number> {
  const changed = new Map<string, number>();
  const tokens = text.split("\0");
  for (let index = 0; index < tokens.length;) {
    const [added, rest] = partition(tokens[index] ?? "");
    const [deleted, named] = partition(rest);
    index += 1;
    if (rest === "") continue;
    const path = named === "" ? tokens[index + 1] : named;
    if (path === undefined) throw new Error("incomplete numstat rename record");
    if (named === "") index += 2;
    const counted = DIGITS.test(added) && DIGITS.test(deleted);
    changed.set(path, counted ? Number(added) + Number(deleted) : 0);
  }
  return changed;
}

/** Lines in an untracked file; a NUL byte marks it binary (0 lines). */
export function untrackedLines(data: Uint8Array): number {
  if (data.includes(0)) return 0;
  const newlines = data.filter((byte) => byte === 0x0a).length;
  return newlines + (data.length > 0 && data[data.length - 1] !== 0x0a ? 1 : 0);
}

function flaggedLine(input: ScopeReportInput, groups: [string, string[]][], over: string[]) {
  const all = groups.flatMap(([, paths]) => paths);
  let flagged = sorted(new Set(all));
  const lines = (path: string) => input.changed.get(path) ?? 0;
  if (over.length > 0 && flagged.length === 0)
    flagged = [...input.changed.keys()]
      .sort((left, right) => lines(right) - lines(left) || byCodePoint(left, right))
      .slice(0, TOP);
  if (flagged.length === 0 && over.length === 0) return "action: ok";
  const why = (path: string) =>
    groups.filter(([, paths]) => paths.includes(path)).map(([label]) => label);
  const labeled = (path: string) => `${path} (${why(path).join(", ") || "largest"})`;
  const shown = input.full ? flagged : flagged.map(labeled);
  const more = `\u2026 ${shown.length - TOP} more (rerun with --full)`;
  const capped = input.full || shown.length <= TOP ? shown : [...shown.slice(0, TOP), more];
  const budget = over.length > 0 ? `; over budget: ${over.join(", ")}` : "";
  return `action: trim: ask the implementer to justify or drop: ${capped.join(", ")}${budget}`;
}

/** The detail lines (with `full`) and the final action line of the scope report. */
export function scopeReport(input: ScopeReportInput): string[] {
  const paths = [...input.changed.keys()];
  const files = paths.length;
  const lines = [...input.changed.values()].reduce((sum, count) => sum + count, 0);
  const patterns = input.expect.map((glob) => globRegExp(glob));
  const manifests = sorted(paths.filter((path) => anyMatch(manifestPatterns, basename(path))));
  const outside = sorted(paths.filter((path) => patterns.length > 0 && !anyMatch(patterns, path)));
  const inStrayDir = (path: string) => STRAY_DIRS.some((dir) => parents(path).includes(dir));
  const isStray = (path: string) => anyMatch(strayPatterns, basename(path)) || inStrayDir(path);
  const stray = sorted(paths.filter(isStray));
  const count = (value: number, max: number | undefined) =>
    `${value}${max === undefined ? "" : `/${max}`}`;
  const listed = (items: string[]) => items.join(", ") || "none";
  const detail = [
    `base: ${input.mergeBase.slice(0, 7)} (merge-base of ${input.base} and ${input.head ?? "HEAD"})`,
    `files: ${count(files, input.maxFiles)}`,
    `lines: ${count(lines, input.maxLines)}`,
    `manifests/lockfiles: ${listed(manifests)}`,
    ...(patterns.length > 0 ? [`outside --expect: ${listed(outside)}`] : []),
    `stray: ${listed(stray)}`,
  ];
  const above = (label: string, value: number, max: number | undefined) =>
    max !== undefined && value > max ? [`${label} ${value}>${max}`] : [];
  const over = [...above("files", files, input.maxFiles), ...above("lines", lines, input.maxLines)];
  const groups = Object.entries({ manifest: manifests, outside, stray });
  return [...(input.full ? detail : []), flaggedLine(input, groups, over)];
}

/** Runs the scope diff in the repository `git` is bound to; untracked files count unless `head` is set. */
export function runScope(
  git: Git,
  read: ReadFile,
  request: ScopeRequest,
  range?: (base: string, head: string) => void,
): ScopeOutcome {
  const probe = git(["rev-parse", "--is-inside-work-tree"]);
  if (probe.code !== 0 || strip(probe.text) !== "true")
    return { code: 1, lines: [...(probe.code === 127 ? NO_GIT : NOT_REPO)] };
  const selected = request.head;
  const head = reviewCommit(git, selected ?? "HEAD");
  if (selected !== undefined && (head === undefined || !isCommitSha(selected.toLowerCase())))
    return { code: 1, lines: [HEAD_ACTION] };
  const bases = mergeBases(git, request.base, head ?? "HEAD") ?? [];
  const [mergeBase] = bases;
  const many = `${request.base} and ${request.head ?? "HEAD"} have ${bases.length} merge-bases`;
  if (bases.length > 1) return failure(`${many} (criss-cross history)`, CHOOSE + bases.join(", "));
  if (mergeBase === undefined)
    return failure(`cannot find a merge-base with ${request.base} ${FETCH}`);
  if (head !== undefined) range?.(mergeBase, head);
  const committed = selected !== undefined && head !== undefined ? [head] : [];
  return reportDiff(git, read, request, mergeBase, committed);
}

function reportDiff(
  git: Git,
  read: ReadFile,
  request: ScopeRequest,
  mergeBase: string,
  committed: string[],
): ScopeOutcome {
  const diff = git(["diff", "--numstat", "-z", "-M", mergeBase, ...committed, "--"]);
  const numstatText = utf8Stdout(diff);
  if (diff.code !== 0)
    return failure(`git diff against merge-base ${mergeBase.slice(0, 7)} failed: ${output(diff)}`);
  let untracked: string[] = [];
  if (request.head === undefined) {
    const others = git(["ls-files", "--others", "--exclude-standard", "-z"]);
    const othersText = utf8Stdout(others);
    if (others.code !== 0) return failure(`git ls-files failed: ${output(others)}`);
    untracked = othersText.split("\0").filter((path) => path !== "");
  }
  const changed = parseNumstat(numstatText);
  for (const path of untracked) {
    try {
      changed.set(path, untrackedLines(read(path)));
    } catch {
      changed.set(path, 0);
    }
  }
  return { code: 0, lines: scopeReport({ ...request, mergeBase, changed }) };
}
