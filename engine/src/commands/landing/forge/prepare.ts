// F9.11-F9.15 (P10), the rest of `orch_landing_preflight._prepare_landing` after the live range read:
// the approved range, the coordinates, the missing commits fetched, the receipt checked, the review
// base and the supplied `--base`/`--head`. It updates the namespace record as Python updates `a`.
import { isAscii, shellQuote } from "../../../commands-dispatch/pycompat.ts";
import { Defer } from "../../review/report-text.ts";
import { given, landCheckCommand, optStr } from "../command.ts";
import { forgeRef } from "../forge-item.ts";
import type { ForgeItem } from "../forge-item.ts";
import { landingMergeBase } from "./base-invariant.ts";
import { PyValueError } from "./errors.ts";
import { ensureCommitsLocal, firstForgeRemote } from "./local-git.ts";
import type { LocalGitPorts } from "./local-git.ts";
import { isDict } from "./py-json.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import { pyTruthy, sameItem } from "./py-value.ts";
import { checkPreflightReceipt, receiptIssuesSortable } from "./receipt-checks.ts";

const RANGE_FIELDS = ["repo", "target", "base", "base_ref", "head"];
const EFFECT_FIELDS = ["merge_queue", "linked_issues", "draft"];

/** What P10 reads besides git. */
export interface PreparePorts extends LocalGitPorts {
  /** `orch_identity_shadow_router.observe_landing_preflight(core, a, repo_dir, item, current, base,
   * saved)`: it stages identity inputs and never fails the landing. */
  observePreflight(
    a: Readonly<Record<string, unknown>>,
    item: ForgeItem,
    current: PyObject,
    base: string,
    saved: PyObject | null,
  ): void;
}

/** The checked range and the receipt, as P10 takes them. */
export interface PrepareInput {
  readonly repoDir: string;
  readonly oneCall: boolean;
  readonly item: ForgeItem;
  readonly current: PyObject;
  readonly saved: PyObject | null;
  /** `_fresh_receipt(core, a)`, which Python builds only for a receipt. */
  readonly freshReceipt: () => string;
}

/** A range field as text. The range check makes each one a str, and Python's set of fields would
 * decide which missing one raises first. */
function field(current: PyObject, key: string): string {
  const value = current.get(key);
  if (typeof value !== "string") throw new Defer(`a live ${key} that is not text`);
  return value;
}

/** `_effect_coordinates(current)`: the range fields, then the queue, issue and draft facts. */
export function effectCoordinates(current: PyObject): PyObject {
  const range: [string, PyJson][] = RANGE_FIELDS.map((key): [string, PyJson] => [
    key,
    field(current, key),
  ]);
  return new Map([
    ...range,
    ...EFFECT_FIELDS.map((key): [string, PyJson] => [key, current.get(key) ?? null]),
  ]);
}

/** `--base` or `--head` as `land-check` was given it, lowered as Python's `str.lower` lowers. */
function supplied(a: Readonly<Record<string, unknown>>, name: string): string | undefined {
  const value = optStr(a, name);
  if (value !== undefined && !isAscii(value)) throw new Defer(`a non-ASCII --${name}`);
  return value?.toLowerCase();
}

/** F9.13: the recovery a one-call landing prints when the review base is missing. */
function fetchRecovery(ports: PreparePorts, a: Record<string, unknown>, input: PrepareInput): void {
  const { item, current, repoDir } = input;
  const remote = firstForgeRemote(ports, repoDir, item.repo) ?? "origin";
  const observed = a["adapter"] === "github" && given(a, "_observed_landing");
  const refs = observed ? [field(current, "base"), `refs/pull/${item.itemId}/head`] : [];
  const argv = ["git", "-C", repoDir, "fetch", remote, ...refs];
  a["_landing_recovery"] = argv.map(shellQuote).join(" ");
}

/** What P10 reads from `a` and the receipt, read before the fetch so that a defer comes first: a
 * fetch would leave Python's own run fewer commits to fetch, and `_auto_fetched_commits` smaller. */
function early(a: Readonly<Record<string, unknown>>, input: PrepareInput) {
  const deadline = a["_wait_checks_deadline"] ?? null;
  if (deadline !== null && typeof deadline !== "number")
    throw new Defer("a wait-checks deadline that is not a number");
  const removal = a["retry_removed"];
  if (given(a, "retry_removed") && typeof removal !== "string")
    throw new Defer("a --retry-removed that is not text");
  const approved = a["_approved_range"];
  if (approved !== undefined && approved !== null && !isDict(approved as PyJson))
    throw new Defer("an approved range that is not a dict");
  // The receipt's base tip and base are lowered by the base invariance; anything but text defers.
  for (const key of ["base_tip", "base"]) {
    const value = input.saved?.get(key) ?? null;
    if (pyTruthy(value) && typeof value !== "string")
      throw new Defer(`a receipt ${key} that is not text`);
  }
  if (input.saved !== null) receiptIssuesSortable(input.current, input.saved);
  return {
    deadline,
    approved: approved as PyJson | undefined,
    base: supplied(a, "base"),
    head: supplied(a, "head"),
    fresh: input.saved === null ? "" : input.freshReceipt(),
    unapproved: landCheckCommand(a, [], ["head", "base"]),
    retry: landCheckCommand(
      a,
      given(a, "retry_removed") ? ["--retry-removed", String(removal)] : [],
    ),
  };
}

/**
 * P10 on the read's `item` and `current` (F9.11-F9.15): the coordinates of the range, with `a`
 * holding the observed range, the fetched commits, the retry command and the review range.
 */
export function prepareRange(
  ports: PreparePorts,
  a: Record<string, unknown>,
  input: PrepareInput,
): readonly (readonly [string, PyJson])[] {
  const { item, current, repoDir, saved } = input;
  const observed = effectCoordinates(current);
  const read = early(a, input);
  a["_observed_range"] = observed;
  if (read.approved !== undefined && !sameItem(read.approved, observed))
    throw new PyValueError(`forge range changed since approval; run ${read.unapproved}`);
  const [base, head] = [field(current, "base"), field(current, "head")];
  const ref = forgeRef(item);
  const coordinates: [string, PyJson][] = [
    ["repo", item.repo],
    ["target", ref],
    ["base_tip", base],
    ["base_ref", field(current, "base_ref")],
    ["head", head],
    ["ref", ref],
    ["risk", (a["risk"] ?? null) as PyJson],
  ];
  const adapter = (a["adapter"] ?? null) as PyJson;
  const options = { prHead: head, adapter, deadline: read.deadline };
  a["_auto_fetched_commits"] = [
    ...ensureCommitsLocal(ports, repoDir, item, [base, head], options),
  ].sort();
  if (saved !== null)
    checkPreflightReceipt(
      ports,
      a,
      { repoDir, item, current, saved, freshReceipt: read.fresh },
      coordinates,
    );
  // `resolve_review_base(core, repo_dir, head, target_tip=base).base`.
  const reviewBase =
    base !== "" && head !== "" ? landingMergeBase(ports, repoDir, base, head) : null;
  if (reviewBase === null) {
    if (input.oneCall) fetchRecovery(ports, a, input);
    throw new PyValueError("fetch both forge commits and ensure they have a unique merge base");
  }
  if ((read.base ?? reviewBase) !== reviewBase || (read.head ?? head) !== head) {
    const command = landCheckCommand(a, ["--base", reviewBase, "--head", head], ["base", "head"]);
    throw new PyValueError(`live review range is ${reviewBase}..${head}; rerun with ${command}`);
  }
  a["_landing_retry_command"] = read.retry;
  ports.observePreflight(a, item, current, reviewBase, saved);
  a["base"] = reviewBase;
  a["head"] = head;
  return coordinates;
}
