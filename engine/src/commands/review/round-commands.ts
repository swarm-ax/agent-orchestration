// #617 P4a: the fix command review-round renders, `_review_fix_command` (orch_review_range_evidence)
// with `_input_ref` (orch_scope), whose change snapshot holds the round's own `--ref`.
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { orchCommand } from "../landing/command.ts";
import type { LandArgs } from "../landing/command.ts";
import { truthy } from "./projection.ts";
import { Defer } from "./report-text.ts";
import type { FixSpec } from "./review-round.ts";

const URL_KEY = pythonRegex(String.raw`\Ahttps?:-`, "i");
const TAIL =
  ' --run-id "$REVIEW_RUN_ID" --evidence "$REVIEW_EVIDENCE" --reviewer "$REVIEWER" --implementer "$IMPLEMENTER"';

/** `str(value)` in `_orch_command`, for the values a row gives as strings. */
const text = (value: unknown): string => {
  if (typeof value !== "string") throw new Defer("a fix command value is not a string");
  return value;
};

/** `_input_ref(core, ref)`: the round's own URL `--ref` for a ledger key such as `https:-github...`. */
export function inputRef(a: LandArgs, ref: string): string {
  if (a.cmd === "land-check") throw new Defer("land-check's input is its target");
  const raw = a.ref;
  if (typeof raw !== "string" || !raw.includes("://") || !URL_KEY.test(ref)) return ref;
  return strip(raw);
}

/** `_review_fix_command(a, repo_dir, repo, ref, base, head, delta=, rebase=, resolves=)`. */
export function reviewFixCommand(a: LandArgs, spec: FixSpec, amend?: string): string {
  const { repoDir, repo, ref, base, head, delta, rebase } = spec;
  const args = ["--repo-dir", repoDir, ...(repo === "" ? [] : ["--repo", repo])];
  args.push("--ref", inputRef(a, ref));
  if (amend !== undefined) {
    args.push("--run-id", amend);
    return (
      orchCommand(a, "review-round", args, ["assets", "catalog", "ledger"]) +
      spec.resolves.map((run) => " --resolves " + shellQuote(run)).join("")
    );
  }
  if (truthy(base)) args.push("--base", text(base));
  if (truthy(head)) args.push("--head", text(head));
  if (truthy(delta)) args.push("--delta-from", text(delta));
  if (rebase !== null) args.push("--rebase-from", rebase.map(text).join(".."));
  let command = orchCommand(a, "review-round", args, ["assets", "catalog", "ledger"]);
  if (!truthy(base)) command += ' --base "$REVIEW_BASE"';
  if (!truthy(head)) command += ' --head "$REVIEW_HEAD"';
  command += ' --from-report "$REVIEW_REPORT_FILE"';
  for (const run of spec.resolves) command += " --resolves " + shellQuote(run);
  return command + TAIL;
}

/** `_rebase_review_command` (orch_review_range_evidence.py). */
export function rebaseReviewCommand(
  a: LandArgs,
  spec: {
    readonly repoDir: string;
    readonly repo: string;
    readonly ref: string;
    readonly old: readonly [string, string];
    readonly base: string;
    readonly head: string;
    readonly author: { readonly model: string } | null;
    readonly merge?: boolean;
    readonly delta?: unknown;
  },
): string {
  const args = [
    "--repo-dir",
    spec.repoDir,
    "--repo",
    spec.repo,
    "--ref",
    inputRef(a, spec.ref),
    "--base",
    spec.base,
    "--head",
    spec.head,
    spec.merge === true ? "--merge-from" : "--rebase-from",
    `${spec.old[0]}..${spec.old[1]}`,
  ];
  let result = '--result "$REVIEW_RESULT"';
  if (truthy(spec.delta)) {
    args.push("--delta-from", text(spec.delta));
    result = '--from-report "$REVIEW_REPORT_FILE"';
  }
  let dynamic = ` --run-id "$REVIEW_RUN_ID" --reviewer "$REVIEWER" ${result} --evidence "$REVIEW_EVIDENCE"`;
  if (spec.author !== null) args.push("--implementer", spec.author.model);
  else dynamic = ' --implementer "$IMPLEMENTER"' + dynamic;
  return orchCommand(a, "review-round", args, ["assets", "catalog", "ledger"]) + dynamic;
}

/** `_committed_scope_command` (orch_scope.py). */
export function committedScopeCommand(
  a: LandArgs,
  repoDir: string,
  ref: string,
  base: string,
  head: string,
  author = "AUTHOR",
): string {
  const args = ["--repo", repoDir, "--base", base, "--head", head, "--ref", inputRef(a, ref)];
  return (
    orchCommand(a, "scope", args, ["assets", "catalog", "ledger"]) +
    ` --author "$${author}" --author-role "$${author}_ROLE"`
  );
}
