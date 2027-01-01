// The positive text-only branch of _ordered_coverage and _text_only_delta.
import { pythonRegex } from "../../parity/regex.ts";
import { linearDelta, reviewCommit, type Git, type Range, type Row } from "./range-delta-git.ts";
import { Defer } from "./report-text.ts";

const FRONT_LINES = pythonRegex(
  String.raw`[^\n\v\f\x1c-\x1e\x85\u2028\u2029]*[\n\v\f\x1c-\x1e\x85\u2028\u2029]|[^\n\v\f\x1c-\x1e\x85\u2028\u2029]+`,
  "g",
);
const REGULAR_CHANGE = pythonRegex(
  String.raw`\A:(000000|100644) 100644 ([0-9a-f]+) ([0-9a-f]+) [AM]\Z`,
);
const TEXT_STATS = pythonRegex(String.raw`\A[0-9]+\t[0-9]+\t`);

export const deferTextHistory = (): never => {
  throw new Defer("text_only_paths rebase history needs Python");
};

function frontMatter(git: Git, oid: string): string {
  const blob = git(["cat-file", "blob", oid]);
  if (blob.code !== 0) return deferTextHistory();
  const content = blob.stdout.startsWith("\uFEFF") ? blob.stdout.slice(1) : blob.stdout;
  const text = content.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const lines = text.match(FRONT_LINES) ?? [];
  if (lines[0] !== "---\n" && lines[0] !== "---") return "";
  const end = lines.findIndex((line, index) => index > 0 && (line === "---\n" || line === "---"));
  return (end === -1 ? lines : lines.slice(0, end + 1)).join("");
}

function nulRecords(output: string): string[] {
  if (output === "") return [];
  if (!output.endsWith("\0") || output.includes("\r")) return deferTextHistory();
  return output.slice(0, -1).split("\0");
}

function requireTextDelta(git: Git, before: string, after: string, paths: readonly string[]): void {
  const tail = [before, after, "--"];
  const raw = git([
    "diff",
    "--raw",
    "-z",
    "--no-renames",
    "--no-abbrev",
    "--no-ext-diff",
    "--ignore-submodules=none",
    ...tail,
  ]);
  if (raw.code !== 0) return deferTextHistory();
  const changes = nulRecords(raw.stdout);
  if (changes.length === 0) return;
  if (changes.length % 2 !== 0) return deferTextHistory();

  const stats = git([
    "diff",
    "--numstat",
    "-z",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    ...tail,
  ]);
  if (stats.code !== 0) return deferTextHistory();
  const text = new Set<string>();
  for (const record of nulRecords(stats.stdout)) {
    const prefix = TEXT_STATS.exec(record);
    if (prefix === null) return deferTextHistory();
    text.add(record.slice(prefix[0].length));
  }

  for (let i = 0; i < changes.length; i += 2) {
    const change = REGULAR_CHANGE.exec(changes[i] ?? "");
    const path = changes[i + 1] ?? "";
    if (change === null || !text.has(path)) return deferTextHistory();
    if (!paths.some((entry) => (entry.endsWith("/") ? path.startsWith(entry) : path === entry)))
      return deferTextHistory();
    const mode = change[1],
      oldBlob = change[2],
      newBlob = change[3];
    if (oldBlob === undefined || newBlob === undefined) return deferTextHistory();
    if (mode === "100644" && frontMatter(git, oldBlob) !== frontMatter(git, newBlob))
      return deferTextHistory();
  }
}

/** Every row is a clean full review. Admit only an unbroken, same-base text carry to old. */
export function checkTextHistory(
  git: Git,
  earlier: readonly Row[],
  old: Range,
  paths: readonly unknown[],
): void {
  const allowed = paths.filter((path): path is string => typeof path === "string" && path !== "");
  if (allowed.length !== paths.length) return deferTextHistory();
  if (earlier.every((row) => row.base === old[0] && row.head === old[1])) return;

  // A linear suffix cannot introduce a merge-resolution requirement in _landing_merge_chain.
  // Use pinned checkout reads, and hand off before locking if an object or ancestry is uncertain.
  if (reviewCommit(git, old[1]) !== old[1]) return deferTextHistory();
  const shallow = git(["rev-parse", "--is-shallow-repository"]);
  if (shallow.code !== 0 || shallow.stdout !== "false\n") return deferTextHistory();
  let cursor = old[1];
  for (let index = earlier.length - 1; index >= 0; index--) {
    const row = earlier[index];
    const prior = row?.head;
    if (row?.base !== old[0] || typeof prior !== "string") return deferTextHistory();
    if (prior === cursor) continue;
    if (
      reviewCommit(git, prior) !== prior ||
      !linearDelta(git, prior, cursor) ||
      git(["merge-base", "--is-ancestor", prior, cursor]).code !== 0
    )
      return deferTextHistory();
    requireTextDelta(git, prior, cursor, allowed);
    cursor = prior;
  }
}
