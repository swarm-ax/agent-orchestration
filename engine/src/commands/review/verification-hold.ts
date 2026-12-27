// The verification hold after a review round is recorded: `hold` in orch_review_verification.py, as
// `_review_round` calls it with `pending == [recorded]` when the row carries unexecuted items. Only
// the round's own row counts here; land-check's `pending_verification` judges the whole PR. The
// action names the select command for a reviewer outside the implementer's family, the fix command
// and, for a ranged row, the owner's waiver. A row Python would render otherwise defers before the
// fix command is asked, so the round renders it before its write and a defer leaves nothing behind.
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { orchCommand } from "../landing/command.ts";
import { pyDumps } from "../landing/forge/executable.ts";
import type { PyJson } from "../landing/forge/py-json.ts";
import { truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { Defer } from "./report-text.ts";

/** The gate reason the hold records. */
export const VERIFICATION = "required-verification";

export interface VerificationInput {
  readonly a: Row;
  readonly repoDir: string;
  readonly repo: string;
  readonly ref: string;
  /** `_opt_str(a, "assets") or def_assets()`. */
  readonly assets: string;
  readonly options: Row;
  /** `_review_fix_command(a, repo_dir, repo, ref, base, head)`. */
  readonly fixCommand: (base: unknown, head: unknown) => string;
}

/** A truthy field Python passes through `str()` or `json.dumps`: a string, else it defers. */
function text(row: Row, key: string): string | undefined {
  const value = row[key];
  if (!truthy(value)) return undefined;
  if (typeof value !== "string") throw new Defer(`the verification hold's ${key} is not a string`);
  return value;
}

/** `hold(...)`'s action for the recorded row; the caller records the gate's hold, then prints it. */
export function verificationAction(input: VerificationInput, row: Row): string {
  const { a, repoDir, repo, ref, options } = input;
  const listed = row.unexecuted;
  if (!Array.isArray(listed) || !listed.every((item) => typeof item === "string"))
    throw new Defer("the unexecuted items are not a list of strings");
  const items = [...new Set(listed)];
  const implementer = text(row, "implementer");
  const [base, head] = [text(row, "base"), text(row, "head")];
  const ranged = base !== undefined && head !== undefined;
  if (ranged && !Object.hasOwn(options, "allow_authorized_exception"))
    throw new Defer("the options do not set allow_authorized_exception");
  const args = ["--role", "reviewer", "--repo-dir", repoDir, "--ref", ref];
  if (ranged) args.push("--base", base, "--head", head);
  if (implementer !== undefined) args.push("--implementer", implementer);
  let select = orchCommand(a, "select", args, ["assets", "catalog", "ledger"]);
  if (implementer === undefined) select += ' --implementer "$IMPLEMENTER"';
  select += ' --risk "$REVIEW_RISK" --available "$CROSS_FAMILY_OFFERS"';
  const review = input.fixCommand(row.base ?? null, row.head ?? null);
  let action =
    `hold required verification (${items.join(", ")}); set CROSS_FAMILY_OFFERS to current offers ` +
    `outside the implementer's family and run ${select}; ` +
    `dispatch a full review covering the items and record with ${review}`;
  if (!ranged) return action;
  const waiver = new Map<string, PyJson>([
    ["repo", repo],
    ["ref", ref],
    ["base", base],
    ["head", head],
    ["approval", "OWNER_WAIVER_REF"],
    ["verification", items.map((s): PyJson => s)],
  ]);
  action +=
    `; or have the owner run "\${EDITOR:-vi}" ${shellQuote(input.assets)} and append ` +
    `${pyDumps(waiver)} to preferences.review.authorized_exceptions using the waiver link`;
  if (!truthy(options.allow_authorized_exception))
    action += " after the owner enables Review-options.allow_authorized_exception on the target";
  return action;
}
