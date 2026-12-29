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
