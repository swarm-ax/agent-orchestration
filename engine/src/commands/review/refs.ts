// Commit and range identity for review commands, matching _review_commit in orch_review_rounds.py,
// merge_base in orch_gate_target.py and _require_safe_ref in orch_review_carb.py. Every command
// runs with --no-replace-objects, so a replace ref cannot change the commit, tree or parents.
import { runGit } from "../../core/entry.ts";
import type { Exec, GitOptions, GitResult } from "../../core/entry.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";

/** Runs git with `args`, writing `input` (if any) to its stdin. */
export type Git = (args: readonly string[], input?: Uint8Array) => GitResult;
const COMMIT_SHA = pythonRegex(String.raw`\A[0-9a-f]{40}(?:[0-9a-f]{24})?\Z`);
// A leading -, a .. range, ord(ch) < 32, "\x7f" or str.isspace() (pythonRegex \s is str.isspace()).
const UNSAFE = pythonRegex(String.raw`\A-|\.\.|[\x00-\x1f\x7f\s]`);
const RANGE_ACTION = "pass the current --base and --head to classify changed paths";

export function reviewGit(exec: Exec, options: GitOptions): Git {
  return (args, input) =>
    runGit(exec, ["--no-replace-objects", ...args], input ? { ...options, input } : options);
}

/** Ledger events that record telemetry, never identity evidence. */
export function isTelemetry(event: unknown): boolean {
  return event === "gate" || event === "usage" || event === "quota-sample";
}

/** A full lowercase SHA-1 or SHA-256 object name. */
export function isCommitSha(value: string): boolean {
  return COMMIT_SHA.test(value);
}

/** The ids that git holds as commits. */
export function presentCommits(git: Git, ids: Iterable<string>): Set<string> {
  const input = Buffer.from([...ids].join("\n") + "\n");
  const out = git(["cat-file", "--batch-check=%(objectname) %(objecttype)"], input);
  const lines = out.stdout.split("\n").filter((line) => line.endsWith(" commit"));
  return new Set(lines.map((line) => line.slice(0, -7)));
}

/** Rejects refs git could read as an option or a range, or that hold control or space characters. */
export function isSafeRef(ref: unknown): ref is string {
  return typeof ref === "string" && ref !== "" && !UNSAFE.test(ref);
}
export function safeRef(ref: unknown, name: string): string {
  if (!isSafeRef(ref)) throw new Error(`invalid ${name} ref`);
  return ref;
}

/** The commit for `HEAD` or a full SHA; a SHA must name that commit itself, not a tag. */
export function reviewCommit(git: Git, revision: unknown): string | undefined {
  if (typeof revision !== "string") return undefined;
  const value = revision === "HEAD" ? revision : revision.toLowerCase();
  if (value !== "HEAD" && !isCommitSha(value)) return undefined;
  const result = git(["rev-parse", "--verify", "--end-of-options", `${value}^{commit}`]);
  const commit = strip(result.text);
  const named = value === "HEAD" || value === commit;
  return result.code === 0 && isCommitSha(commit) && named ? commit : undefined;
}

/** Every merge base (two or more on criss-cross history); unlike Python, unsafe refs never reach git. */
export function mergeBases(git: Git, left?: string, right?: string): string[] | undefined {
  if (!isSafeRef(left) || !isSafeRef(right)) return undefined;
  const result = git(["merge-base", "--all", left, right]);
  const bases = strip(result.text).split("\n");
  return result.code === 0 && bases.every(isCommitSha) ? bases : undefined;
}
/** The unique merge base, else undefined (criss-cross too), like Python merge_base. */
export function uniqueMergeBase(git: Git, left?: string, right?: string): string | undefined {
  const bases = mergeBases(git, left, right);
  return bases?.length === 1 ? bases[0] : undefined;
}

export type ReviewRange = { ok: true; base: string; head: string } | { ok: false; action: string };

/** Both ends of a reviewed range as full commit SHAs; an empty or absent head means HEAD. */
export function reviewRange(git: Git, base: unknown, head: unknown): ReviewRange {
  const from = reviewCommit(git, base);
  const to = reviewCommit(git, typeof head === "string" && head !== "" ? head : "HEAD");
  if (from === undefined || to === undefined) return { ok: false, action: RANGE_ACTION };
  return { ok: true, base: from, head: to };
}
