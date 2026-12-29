import { pythonRegex } from "../../parity/regex.ts";
import type { Git } from "../review/refs.ts";
import type { VersionFacts } from "./version-observation.ts";

const OID = "[0-9a-f]{40}";
const stage = pythonRegex(String.raw`\A(100644|100755) (${OID}) ([123])\t(.+)\Z`, "s");
const modified = pythonRegex(String.raw`\A:(100644|100755) \1 ${OID} (${OID}) M\Z`);
const markerRun = pythonRegex(String.raw`\A[<|=>]+`);
const carriageReturn = pythonRegex(String.raw`\r\Z`);
const treeId = pythonRegex(String.raw`\A${OID}\Z`);
type Stage = { mode: string; oid: string };

function bytes(data: Uint8Array): string {
  let out = "";
  for (const byte of data) out += String.fromCharCode(byte);
  return out;
}

function rawInput(data: string): Uint8Array {
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data.charCodeAt(i);
  return out;
}

function markerWidth(blobs: readonly string[]): number {
  let width = 7;
  for (const blob of blobs)
    for (const line of blob.split("\n"))
      width = Math.max(width, (markerRun.exec(line)?.[0].length ?? 0) + 2);
  return width;
}

function splitHunks(out: string, marks: readonly string[]) {
  const parts: string[] = [];
  let offset = 0;
  for (let start = 0; start < out.length;) {
    const end = out.indexOf("\n", start);
    if (end === -1) break;
    const line = out.slice(start, end).replace(carriageReturn, "");
    if (marks.includes(line)) {
      parts.push(out.slice(offset, start), line);
      offset = end + 1;
    }
    start = end + 1;
  }
  parts.push(out.slice(offset));
  return parts;
}

function matchBlocks(parts: readonly string[], marks: readonly string[], target: string) {
  let pos = 0;
  for (let i = 0; i + 8 < parts.length; i += 8) {
    const [context = "", start, ours = "", base, removed, middle, theirs = "", end] = parts.slice(
      i,
      i + 8,
    );
    if (
      start !== marks[0] ||
      base !== marks[1] ||
      removed !== "" ||
      middle !== marks[2] ||
      end !== marks[3] ||
      !ours.endsWith("\n") ||
      !theirs.endsWith("\n") ||
      !target.startsWith(context, pos)
    )
      return undefined;
    pos += context.length;
    const length = ours.length + theirs.length;
    const selected = target.slice(pos, pos + length);
    if (selected !== ours + theirs && selected !== theirs + ours) return undefined;
    pos += length;
  }
  return pos;
}

export function matchesUnionBlob(git: Git, ids: readonly string[]): boolean {
  const read = ids.map((oid) => git(["cat-file", "blob", oid]));
  if (read.some((blob) => blob.code !== 0 || blob.stdoutBytes.includes(0))) return false;
  const blobs = read.map((blob) => bytes(blob.stdoutBytes));
  const target = blobs[3] ?? "";
  const width = markerWidth(blobs.slice(0, 3));
  if (width > 128) return false;
  const merge = git([
    "merge-file",
    "--diff3",
    "--marker-size=" + width,
    "-L",
    "ours",
    "-L",
    "base",
    "-L",
    "theirs",
    "--object-id",
    "--stdout",
    ids[1] ?? "",
    ids[0] ?? "",
    ids[2] ?? "",
  ]);
  if (merge.code <= 0 || merge.code >= 127) return false;
  const out = bytes(merge.stdoutBytes);
  const marks = [
    "<".repeat(width) + " ours",
    "|".repeat(width) + " base",
    "=".repeat(width),
    ">".repeat(width) + " theirs",
  ];
  const parts = splitHunks(out, marks);
  if (parts.length !== 8 * merge.code + 1) return false;
  const pos = matchBlocks(parts, marks, target);
  if (pos === undefined) return false;
  const trailing = parts.at(-1) ?? "";
  // merge-file can synthesize a newline inside a conflict at EOF.
  return (
    target.slice(pos) === trailing &&
    (trailing !== "" || blobs.slice(1, 3).every((blob) => blob.endsWith("\n")))
  );
}

function conflictStages(fields: readonly string[]) {
  const end = fields.indexOf("");
  if (end <= 0 || end === fields.length - 1) return undefined;
  const conflicts = new Map<string, Stage[]>();
  for (const entry of fields.slice(0, end)) {
    const [, mode, oid, number, path] = stage.exec(entry) ?? [];
    if (mode === undefined || oid === undefined || number === undefined || path === undefined)
      return undefined;
    const stages = conflicts.get(path) ?? [];
    if (number !== String(stages.length + 1) || (stages.length > 0 && stages[0]?.mode !== mode))
      return undefined;
    stages.push({ mode, oid });
    conflicts.set(path, stages);
  }
  return conflicts;
}

function defaultAttributes(git: Git, old: VersionFacts, now: VersionFacts, path: string) {
  const input = rawInput(path + "\0");
  const prefix = path + "\0merge\0";
  return ["", now.base, old.head, now.head].every((source) => {
    const flags = source === "" ? [] : ["--source=" + source];
    const attr = git(["check-attr", ...flags, "-z", "--stdin", "merge"], input);
    const value = bytes(attr.stdoutBytes);
    return attr.code === 0 && (value === prefix + "unspecified\0" || value === prefix + "set\0");
  });
}

function matchingBlobs(
  git: Git,
  old: VersionFacts,
  now: VersionFacts,
  path: string,
  ids: string[],
) {
  const names = [old.base, now.base, old.head].map((commit) => commit + ":" + path + "\0");
  const result = git(["cat-file", "--batch-check=%(objectname)", "-Z"], rawInput(names.join("")));
  return result.code === 0 && result.stdout === ids.join("\0") + "\0";
}

export function matchesUnionConflict(
  git: Git,
  old: VersionFacts,
  now: VersionFacts,
  replay: Uint8Array,
): boolean {
  const [tree = "", ...fields] = bytes(replay).split("\0");
  const conflicts = conflictStages(fields);
  if (!treeId.test(tree) || conflicts === undefined || conflicts.size === 0) return false;
  const result = git([
    "diff-tree",
    "-r",
    "--no-renames",
    "--raw",
    "--no-abbrev",
    "--ignore-submodules=none",
    "-z",
    tree,
    now.tree,
    "--",
  ]);
  const diff = bytes(result.stdoutBytes).split("\0");
  if (result.code !== 0 || diff.length !== 2 * conflicts.size + 1 || diff.pop() !== "")
    return false;
  for (let i = 0; i < diff.length; i += 2) {
    const path = diff[i + 1] ?? "";
    const stages = conflicts.get(path);
    const [, mode, target] = modified.exec(diff[i] ?? "") ?? [];
    if (stages?.length !== 3 || mode !== stages[0]?.mode || target === undefined) return false;
    const ids = stages.map((entry) => entry.oid);
    if (
      !matchingBlobs(git, old, now, path, ids) ||
      !defaultAttributes(git, old, now, path) ||
      !matchesUnionBlob(git, [...ids, target])
    )
      return false;
    conflicts.delete(path);
  }
  return conflicts.size === 0;
}
