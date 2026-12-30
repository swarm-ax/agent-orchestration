// What _review_round (orch_review_rounds.py) decides between its ledger snapshot and the recorded
// turn: _round_policy, the row it hands to _record_review (review_result, _review_identity in
// review-identity.ts, _review_range), the escalation threshold _finish_recording reads, and which
// raised errors the command reports as ledger access or as the action. The checkout's repository
// name, the policy and options readers, the reviewed range and what the identity reads are ports.
import { preference } from "../../core/assets.ts";
import { pythonRegex } from "../../parity/regex.ts";
import {
  MergeChainVerificationError,
  PyOSError,
  PyUnicodeError,
  PyValueError,
} from "../landing/forge/errors.ts";
import { AppendFailed } from "../ledger/store.ts";
import { MalformedRowError } from "./ledger-read.ts";
import type { ReviewOptions } from "./outcome.ts";
import { truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { Defer, isAscii } from "./report-text.ts";
import { reviewResult } from "./review-cli.ts";
import { reviewIdentity } from "./review-identity.ts";
import type { IdentityPorts } from "./review-identity.ts";

/** `_assets_at(ap)`: the view the command reads, and the file text it was parsed from. */
export interface RoundAssets {
  /** The assets mapping, as `preference` reads it. */
  readonly map: Parameters<typeof preference>[0];
  readonly text: string;
  /** The view's `harness`, the one `detect_harness` found; absent or null without one. */
  readonly harness?: string | null;
}

/** `orch_gate_target.review(...)`: the target tip's facts the round reads. */
export interface RoundTarget {
  readonly reviewable: unknown;
  readonly policy: Row;
  readonly skillHold?: string | undefined;
  /** The fetched target tip `review_merge_base` checks the base against, when it is known. */
  readonly tip?: string | undefined;
  /** False when the tip's High risk rules cannot raise the range's risk; absent means unknown. */
  readonly mayPromote?: (base: string, head: string) => boolean;
  /** The reviewable target a row on `head` records as `version_target`. */
  readonly version?: {
    readonly head: string;
    readonly target: readonly [branch: string, tip: string, remote: string | null];
  };
  /** The full gathered `Target` snapshot for under-lock equality rechecks. */
  readonly gathered?: unknown;
}

export interface PolicyPorts {
  /** `core._log_repo(None, aliases, root)`: the checkout's own repository name. */
  readonly checkoutRepo: (root: string, assets: RoundAssets) => string | undefined;
  /** `core._project_options(root, strict_review=strict)`. */
  readonly projectOptions: (root: string, strict: boolean) => Row;
  /** `_review_options(assets, policy)`. */
  readonly reviewOptions: (assets: RoundAssets, policy: Row) => ReviewOptions & Row;
}

const given = (value: unknown): boolean => value !== undefined && value !== null;

/** `_round_policy(...)`'s options: the target's when it is fresh, the checkout's otherwise. */
export function roundPolicy(
  a: Row,
  target: RoundTarget | undefined,
  root: string,
  repo: string,
  assets: RoundAssets,
  ports: PolicyPorts,
): ReviewOptions & Row {
  const local = given(a.repo_dir) || !given(a.repo) || repo === ports.checkoutRepo(root, assets);
  const fresh = local && target !== undefined && truthy(target.reviewable);
  const checkout = local ? ports.projectOptions(root, truthy(a.text_only) && !fresh) : {};
  const options = ports.reviewOptions(assets, fresh ? target.policy : checkout);
  if (!fresh || need(options, "post_cap_fix_review") === "once") return options;
  // Python keeps the checkout's round budget for default configurations until #910.
  const budget = ports.reviewOptions(assets, checkout);
  need(budget, "max_rounds");
  return { ...options, max_rounds: budget.max_rounds, on_cap: need(budget, "on_cap") };
}

function need(row: Row, key: string): unknown {
  if (!Object.hasOwn(row, key)) throw new Defer(`the review options have no ${key}`);
  return row[key];
}

/** `_review_range`: `reviewed_range`'s fields with `--base`, else none, or why evidence needs them. */
function reviewRange(a: Row, range: () => Row): Row {
  if (given(a.merge_from) && (given(a.rebase_from) || given(a.delta_from)))
    throw new PyValueError("use --merge-from without --rebase-from or --delta-from");
  if (given(a.base)) return range();
  const evidence = truthy(a.delta_from) || truthy(a.evidence) || truthy(a.dirty);
  if (given(a.rebase_from) || given(a.merge_from) || evidence)
    throw new PyValueError("pass --base SHA and --head SHA for range evidence");
  return {};
}

export type RoundRow =
  | { readonly kind: "row"; readonly row: Row }
  | {
      readonly kind: "invalid";
      readonly message: string;
      readonly example?: readonly [string, string];
    };

/**
 * The row `_review_round` builds; it prints the report's advisories as Python's parser does. `range`
 * is `reviewed_range` for `--base`; `identity` is what the reviewer identity reads.
 */
export function roundRow(
  a: Row,
  repo: string,
  ref: string,
  home: string | undefined,
  print: (line: string) => void,
  range: () => Row,
  identity: IdentityPorts,
): RoundRow {
  const row: Record<string, unknown> = { repo, ref, run_id: a.run_id };
  if (truthy(a.self_review))
    return { kind: "row", row: { ...row, event: "self-review", role: "implementer" } };
  const outcome = reviewResult(a, home);
  for (const line of outcome.advisories) print(line);
  if (outcome.kind === "invalid") return outcome;
  const { result, counts, unexecuted, items } = outcome;
  if (items.length > 0) row.items = items;
  const reviewer = reviewIdentity(a, repo, ref, identity);
  Object.assign(row, { event: "review-round", role: "reviewer" }, reviewer, reviewRange(a, range));
  if (given(result)) row.result = result;
  // Python adds the counts exactly when it reports them; their JS sum rounds past 2**53.
  const sum = Object.values(counts).reduce((total, count) => total + count, 0);
  if (!Number.isSafeInteger(sum)) throw new Defer("a finding total past 2**53");
  if (truthy(counts)) row.finding_classes = counts;
  if (unexecuted.length > 0) row.unexecuted = unexecuted;
  if (truthy(a.resolves)) row.resolves = [...new Set(a.resolves as string[])];
  return { kind: "row", row };
}

const PY_NUMBER = pythonRegex(String.raw`^-?\d+(?:\.\d+)?\Z`);
const NOT_NUMERAL = pythonRegex(String.raw`[^0-9.]+`);
const DECIMAL = pythonRegex(String.raw`^[0-9]+\.[0-9]+\Z`);

/** `_escalation_prefs(assets)["findings"]`: an int of at least 1, else 3. */
export function escalationThreshold(assets: RoundAssets): number {
  const value = preference(assets.map, "escalation.findings");
  // Python's `\d` reads these digits as a number; a quoted string would be one too.
  if (typeof value === "string" && !isAscii(value) && PY_NUMBER.test(value))
    throw new Defer("escalation.findings spells a number in digits outside ASCII");
  if (typeof value !== "number") return 3;
  if (!Number.isFinite(value)) throw new Defer("escalation.findings overflows a double");
  if (!Number.isInteger(value)) return 3;
  if (!Number.isSafeInteger(value)) throw new Defer("escalation.findings is an int past 2**53");
  // The parser reads `5` and `5.0` alike; Python reads `5.0` as a float. A scalar is a whole run of
  // digits and dots in the text, so the int is proven only while no decimal run has its value.
  const runs = assets.text.split(NOT_NUMERAL);
  if (runs.some((run) => DECIMAL.test(run) && Number(run) === value))
    throw new Defer("escalation.findings may be a float");
  return value >= 1 ? value : 3;
}

const ACCESS = "restore ledger access before recording the review round";

/** The action for what `_review_round`'s `except` clauses catch, or undefined to raise it. */
export function recordFailure(error: unknown, print?: (line: string) => void): string | undefined {
  if (error instanceof PyOSError || error instanceof PyUnicodeError) return ACCESS;
  if (error instanceof AppendFailed) return ACCESS;
  if (error instanceof MergeChainVerificationError) {
    print?.(`advisory: ${error.diagnostic}`);
    return error.message;
  }
  if (error instanceof PyValueError || error instanceof MalformedRowError) return error.message;
  return undefined;
}
