// The lines and commands of the round report: _print_review_range, _review_relation,
// _redesign_action and LAST_FIX_ROUND in orch_review_identity_reporting.py, commit_action in
// orch_review_candidate.py, cap_command and cap_action in orch_review_cap_report.py,
// followup_disposition in orch_review_policy.py, and the family, resolved-findings, red-CI,
// escalation, finding-count and land-check text _report_review_round prints.
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { optStr, orchCommand } from "../landing/command.ts";
import type { LandArgs } from "../landing/command.ts";
import { safeRef } from "../shared/flat-ref.ts";
import { isMap, projectedCounts, truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { Defer } from "./report-text.ts";
import { shown } from "./resolutions.ts";
import { need, pyEquals, PythonRaises } from "./values.ts";

export type Print = (line: string) => void;
export const ACTION = "action: ";
const FILES = ["assets", "catalog", "ledger"];
export const LAST_FIX_ROUND =
  "last fix round before the cap: fix only the blocking findings and defer new design rows";

/** `_review_discovery(a) is None`: neither `--review-discovery` nor `--available` is a string. */
export const undiscovered = (a: LandArgs): boolean =>
  optStr(a, "review_discovery") === undefined && optStr(a, "available") === undefined;

/** `_review_relation(author_family, reviewer_family)`. */
export const reviewRelation = (author: unknown, reviewer: unknown): string =>
  pyEquals(author, reviewer) ? "same-family" : "cross-family";

/** The review families line, or the relation line under reviewer discovery. */
export function printFamilies(a: LandArgs, recorded: Row, print: Print): void {
  if (!truthy(recorded.family) || !truthy(recorded.base)) return;
  const sameModel = truthy(recorded.model) && pyEquals(recorded.model, recorded.implementer);
  const tag = sameModel ? " (same-model, fresh context)" : "";
  const [author, family] = [need(recorded, "author_family"), need(recorded, "family")];
  const run = shown(a.run_id);
  if (undiscovered(a))
    print(`review families: ${shown(author)} -> ${shown(family)}${tag}; run ${run}`);
  else print(`review relation: ${reviewRelation(author, family)}${tag}; run ${run}`);
}

/** `_print_review_range(recorded)`. */
export function printReviewRange(recorded: Row, print: Print): void {
  if (!truthy(recorded.base)) return;
  const delta = recorded.delta_from;
  const candidate = truthy(recorded.candidate_sha256);
  const dirty = candidate ? ", candidate tree" : truthy(recorded.dirty) ? ", dirty tree" : "";
  const scope = recorded.scope;
  if (scope === "range-diff" || scope === "merge-resolution") {
    const old = `${shown(need(recorded, "old_base"))}..${shown(need(recorded, "old_head"))}`;
    const range = `${shown(recorded.base)}..${shown(need(recorded, "head"))}`;
    print(`evidence: ${old} -> ${range} (${scope})`);
    return;
  }
  const start = shown(truthy(delta) ? delta : recorded.base);
  const kind = truthy(delta) ? "delta" : "full";
  print(`evidence: ${start}..${shown(need(recorded, "head"))} (${kind}${dirty})`);
}

/** `"resolved findings: " + ", ".join(resolved)`. */
export function resolvedLine(resolved: unknown): string {
  const items =
    typeof resolved === "string" ? Array.from(resolved) : Array.isArray(resolved) ? resolved : null;
  if (items === null) {
    if (isMap(resolved)) return resolvedLine(Object.keys(resolved));
    throw new PythonRaises("resolves is not iterable");
  }
  if (!items.every((item) => typeof item === "string"))
    throw new PythonRaises("resolves holds a non-string");
  return "resolved findings: " + items.join(", ");
}

/** The red-CI retry and action after a clean review with failed checks. */
export function ciActions(
  failures: string,
  head: string,
  retry: string,
  state: string | undefined,
): { readonly ciRetry: string; readonly ciAction: string } {
  const command = `${retry} --forge-state ${shellQuote(state ?? "")}`;
  const ciRetry = `rerun ${failures} on ${head}`;
  const ciAction =
    `${ciRetry}, or fix the failures, review the delta, refresh the forge state for the fixed head, ` +
    `and record the new review with ${command}`;
  return { ciRetry, ciAction };
}

/** `recorded["head"]` as printed. */
export const headOf = (row: Row): string => shown(need(row, "head"));

/** `commit_action(core, a, root, row)`. */
export function commitAction(a: LandArgs, where: unknown, row: Row): string {
  const root = shown(where);
  const explicit = truthy(a.repo) ? ["--repo-name", shown(a.repo)] : [];
  const args = ["--ref", shown(need(row, "ref")), "--repo", root, ...explicit];
  const command = orchCommand(a, "land-check", args, FILES);
  const cd = ["cd", root].map(shellQuote).join(" ");
  const commit = `(${cd} && test "$(git write-tree)" = ${headOf(row)} && git commit)`;
  return `${commit} && ${command} --risk "$REVIEW_RISK"`;
}

/** The land-check a nonblocking round runs after the follow-ups are disposed. */
export function disposeCommand(a: LandArgs, ref: string, recorded: Row): string {
  const args = ["--ref", ref, "--repo-name", shown(need(recorded, "repo"))];
  if (a.repo_dir !== undefined && a.repo_dir !== null) args.push("--repo", shown(a.repo_dir));
  if (truthy(recorded.base))
    args.push("--base", shown(recorded.base), "--head", shown(need(recorded, "head")));
  return orchCommand(a, "land-check", args, FILES);
}

/** `_redesign_action(core, a, ref)`. */
export function redesignAction(a: LandArgs, ref: string): string {
  const select = orchCommand(a, "select", ["--role", "reviewer", "--ref", ref], []);
  return (
    `stop-and-redesign; no fix round; one final review (${select}); ` +
    "then see references/review.md#redesign-after-the-cap"
  );
}

/** The implementer escalation `_report_review_round` appends after rework or blocking findings. */
export function escalateStep(
  ref: string,
  rung: unknown,
  total: number,
  threshold: number,
  dirs: readonly unknown[] = [],
): string {
  if (typeof rung !== "string")
    throw new PythonRaises("the rung is not a string", "AttributeError");
  const current = rung.startsWith("<") ? rung : shellQuote(rung);
  const cause = total >= threshold ? `findings --findings ${total}` : "rework";
  return (
    `; run orch.py escalate --role implementer --ref ${shellQuote(safeRef(ref, dirs))} --current ${current} ` +
    `--cause ${cause} --available <provider:model,...> --complexity <complexity> --risk <risk>`
  );
}

/** `cap_command(core, a, ref, repo, root, *range_args)`. */
export function capCommand(
  a: LandArgs,
  ref: unknown,
  repo: unknown,
  root?: unknown,
  ...extra: string[]
): string {
  const named = truthy(repo) ? ["--repo-name", shown(repo)] : [];
  const dir = truthy(root) ? ["--repo-dir", shown(root)] : [];
  return orchCommand(
    a,
    "review-round",
    ["--cap", "--ref", shown(ref), ...named, ...dir, ...extra],
    FILES,
  );
}

/** `cap_action(core, a, ref, repo, options, root)`. */
export function capAction(
  a: LandArgs,
  ref: unknown,
  repo: unknown,
  options: Row,
  root?: unknown,
): string {
  const command = capCommand(a, ref, repo, root);
  if (need(options, "on_cap") === "ask")
    return `run ${command}, then report it to the user with the evidence`;
  return `run ${command}`;
}

/** `followup_disposition(count, accepted, options)`. */
export function followupDisposition(count: number, accepted: number, options: Row): string {
  const acceptedRisk = `add ${accepted} line(s) to Accepted risk`;
  if (count === 0) return acceptedRisk;
  const target = options.followup_target;
  const destination = truthy(target)
    ? `otherwise comment on ${shown(target)} for minor findings`
    : "otherwise file one issue per verifiable cause";
  return (
    `group ${count} follow-up finding(s) by cause; search topic issue; ` +
    `use canonical issue for P0–P2 or gate gaps; ${destination}; ${acceptedRisk}`
  );
}

/** `"accepted-risk" in options["after_cap_nonblocking"]`. */
export function acceptsRisk(options: Row): boolean {
  const classes = need(options, "after_cap_nonblocking");
  if (typeof classes === "string" || Array.isArray(classes))
    return classes.includes("accepted-risk");
  if (isMap(classes)) return Object.hasOwn(classes, "accepted-risk");
  throw new PythonRaises("after_cap_nonblocking is not a container");
}

/** A finding count Python adds and prints as an int. */
export function tally(value: unknown): number {
  if (!Number.isSafeInteger(value)) throw new Defer("finding count is not an int");
  return value as number;
}

/** The counts `adjudicate.projected` returns, `.get` and `.values()` on them, and the accepted risks. */
export interface Totals {
  readonly counts: Readonly<Record<string, unknown>>;
  /** `"accepted-risk" in options["after_cap_nonblocking"]`. */
  readonly accepts: boolean;
  readonly accepted: number;
  readonly issues: number;
}

/** `projected(row, options)`, or `projected(row, options) or {}` when `fallback` is set. */
export function projectedTotals(row: Row, options: Row, fallback = false): Totals {
  const projected = projectedCounts(row, options);
  const counts = fallback && !truthy(projected) ? {} : projected;
  if (!isMap(counts)) throw new PythonRaises("finding counts are not a map", "AttributeError");
  const accepts = acceptsRisk(options);
  const accepted = accepts ? tally(counts["accepted-risk"] ?? 0) : 0;
  const total = Object.values(counts).reduce((sum: number, value) => sum + tally(value), 0);
  if (!Number.isSafeInteger(total)) throw new Defer("a finding total past 2**53");
  return { counts, accepts, accepted, issues: total - accepted };
}
