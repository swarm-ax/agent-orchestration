import { Buffer } from "node:buffer";

import { pythonRegex } from "./parity/regex.ts";
import type { ReviewFile, ReviewLine } from "./review-pack/entry.ts";
import { hermeticRange, type HermeticRange } from "./review-pack/hermetic-git.ts";

type File = { path: string; previousPath?: string; similarity?: number; hunks: Hunk[] };
type Hunk = { header: string; lines: ReviewLine[] };
type Range = { line: number; left: number };
type Cursor = { hunk: Hunk; old: Range; next: Range };

const hunkHeader = pythonRegex(String.raw`^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@`);
const gitHeader = pythonRegex(
  String.raw`^diff --git ("(?:[^"\\]|\\.)*"|a/.*) ("(?:[^"\\]|\\.)*"|b/.*)$`,
);
const gitEscape = pythonRegex(String.raw`\\([0-7]{3}|[abtnvfr"\\])`);
const escapes: Record<string, string> = {
  a: "\x07",
  b: "\b",
  t: "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
  '"': '"',
  "\\": "\\",
};

function decodeEscape(code: string): Buffer {
  return code.length === 3
    ? Buffer.from([Number.parseInt(code, 8)])
    : Buffer.from(escapes[code] ?? code);
}

function unquote(value: string): string {
  if (!value.startsWith('"') || !value.endsWith('"')) return value;
  const chunks = value
    .slice(1, -1)
    .split(gitEscape)
    .map((part, index) => (index % 2 === 0 ? Buffer.from(part) : decodeEscape(part)));
  return Buffer.concat(chunks).toString("utf8");
}

function path(value: string, prefix: string): string {
  const name = unquote(value);
  return name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

function hunkLine(cursor: Cursor, line: string): void {
  const text = line.slice(1);
  switch (line.charAt(0)) {
    case "+":
      cursor.hunk.lines.push({ kind: "add", text, line: cursor.next.line++ });
      cursor.next.left--;
      break;
    case "-":
      cursor.hunk.lines.push({ kind: "delete", text, line: cursor.old.line++ });
      cursor.old.left--;
      break;
    case " ":
      cursor.hunk.lines.push({ kind: "context", text, line: cursor.next.line++ });
      cursor.old.line++;
      cursor.old.left--;
      cursor.next.left--;
      break;
    default:
      throw new Error("Invalid or truncated unified diff hunk");
  }
  if (cursor.old.left < 0 || cursor.next.left < 0)
    throw new Error("Invalid unified diff hunk length");
}

function startHunk(file: File, header: string): Cursor {
  const [, old, oldCount = "1", next, nextCount = "1"] = hunkHeader.exec(header) ?? [];
  if (old === undefined || next === undefined)
    throw new Error("Expected a two-way unified diff hunk");
  const hunk = { header, lines: [] };
  file.hunks.push(hunk);
  return {
    hunk,
    old: { line: Number(old), left: Number(oldCount) },
    next: { line: Number(next), left: Number(nextCount) },
  };
}

function updateMetadata(file: File, line: string): void {
  if (line.startsWith("rename from ") || line.startsWith("copy from ")) {
    file.previousPath = unquote(line.slice(line.indexOf(" from ") + 6));
  } else if (line.startsWith("rename to ") || line.startsWith("copy to ")) {
    file.path = unquote(line.slice(line.indexOf(" to ") + 4));
  } else if (line.startsWith("similarity index ")) {
    file.similarity = Number.parseInt(line.slice(17), 10);
  }
}

/** X from "a/X b/X": the one split whose halves match (their length fixes it), even when X has
 * " b/". A binary, mode-only or empty file has no ---/+++ line to name it again. A rename has
 * no such split; its "rename to" line names the path. */
function samePath(names: string): string | undefined {
  const name = names.slice(2, 2 + Math.floor((names.length - 5) / 2));
  return names === `a/${name} b/${name}` ? name : undefined;
}

function gitFileHeader(line: string): File {
  const [, , target] = gitHeader.exec(line) ?? [];
  if (target === undefined) throw new Error("Invalid Git diff file header");
  return { path: samePath(line.slice("diff --git ".length)) ?? path(target, "b/"), hunks: [] };
}

function pairedPath(oldHeader: string, newHeader: string): string {
  const old = oldHeader.slice(4).split("\t")[0] ?? "";
  const next = newHeader.slice(4).split("\t")[0] ?? "";
  return next === "/dev/null" ? path(old, "a/") : path(next, "b/");
}

function incomplete(cursor: Cursor | undefined): cursor is Cursor {
  return cursor !== undefined && (cursor.old.left !== 0 || cursor.next.left !== 0);
}

export function parseUnifiedDiff(patch: string): ReviewFile[] {
  const files: File[] = [];
  const lines = patch.split(pythonRegex(String.raw`\r?\n`));
  let file: File | undefined;
  let cursor: Cursor | undefined;
  let gitFile = false;
  for (const [index, line] of lines.entries()) {
    if (line === "\\ No newline at end of file") continue;
    if (incomplete(cursor)) {
      hunkLine(cursor, line);
      continue;
    }
    const following = lines[index + 1];
    if (line.startsWith("diff --git ")) {
      file = gitFileHeader(line);
      files.push(file);
      gitFile = true;
    } else if (line.startsWith("--- ") && following?.startsWith("+++ ") === true) {
      const target = pairedPath(line, following);
      if (!gitFile || !file) {
        file = { path: target, hunks: [] };
        files.push(file);
      } else file.path = target;
      gitFile = false;
    } else if (line.startsWith("@@")) {
      if (!file) throw new Error("A unified diff hunk requires a file header");
      cursor = startHunk(file, line);
    } else if (file && gitFile) {
      updateMetadata(file, line);
    }
  }
  if (incomplete(cursor)) throw new Error("Truncated unified diff hunk");
  if (patch.trim() && files.length === 0) throw new Error("Expected a unified diff");
  return files.map((parsed): ReviewFile => ({ ...parsed }));
}

/** One pinned range for --base/--head: the patch and the lineage read the same two commits. */
export function gitRange(base: string, head: string): HermeticRange {
  const sha = pythonRegex("^[0-9a-f]{7,64}$", "i");
  if (!sha.test(base) || !sha.test(head))
    throw new Error("--base and --head require hexadecimal commit SHAs");
  return hermeticRange(base, head);
}
