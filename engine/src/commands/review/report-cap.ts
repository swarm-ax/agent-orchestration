// The review cap reports: report_cap_decision, _land, _redesign and pending_correction in
// orch_review_cap_report.py, and report_recorded_cap and cap_rebase_receipt in orch_review_cap.py. The
// identity router's count bundle and the correction cycle's reads are hooks.
import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import { optStr, orchCommand } from "../landing/command.ts";
import type { LandArgs } from "../landing/command.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { numberedRounds } from "./outcome.ts";
import { truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { ACTION, followupDisposition, projectedTotals } from "./report-lines.ts";
import type { Print } from "./report-lines.ts";
import { Defer } from "./report-text.ts";
import { sameRun, shown } from "./resolutions.ts";
import { need } from "./values.ts";

const FILES = ["assets", "catalog", "ledger"];
const BRIEF =
  "Final review brief. Compare the exact head with the base. Block only for regressions vs base, " +
  "security issues, data loss, false passes, or hangs. Record any other observations as follow-ups.";

/** `cap_rebase_receipt(row)`. */
export const capRebaseReceipt = (row: Row): boolean =>
  row.cap_decision === "land" && (row.scope === "range-diff" || row.full_rebase === true);

export interface CapDecision {
  readonly a: LandArgs;
  readonly root: unknown;
  readonly repo: unknown;
  readonly ref: unknown;
  readonly decision: Row;
  readonly final: Row;
  readonly options: Row;
  /** The rounds `_redesign` prints; `report_cap_decision` reads them itself when the caller passes none. */
  readonly rounds: readonly Row[];
}

function land({ a, root, repo, ref, final, options }: CapDecision, print: Print): void {
  const range = ["--base", shown(need(final, "base")), "--head", shown(need(final, "head"))];
  const args = ["--repo", shown(root), "--repo-name", shown(repo), "--ref", shown(ref), ...range];
  const command = orchCommand(a, "land-check", args, FILES);
  const { counts, accepted, issues } = projectedTotals(final, options, true);
  const followups =
    Object.keys(counts).length > 0
      ? followupDisposition(issues, accepted, options) + ", then "
      : "";
  const retry = truthy(final.red_ci)
    ? `rerun the failing checks on ${shown(final.head)}, then `
    : "";
  print(
    `${ACTION}${retry}${followups}run ${command} --risk "$REVIEW_RISK" and follow its landing action`,
  );
}

/** `*(row.get("evidence") or [])`. */
function listed(value: unknown): readonly unknown[] {
  if (!truthy(value)) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === "string") return Array.from(value);
  throw new Defer("evidence is not a list");
}

/** `core._shown(value, 200)`: at most 200 code points, ending in an ellipsis when cut. */
function clipped(value: string): string {
  const points = Array.from(value);
  return points.length <= 200 ? value : points.slice(0, 199).join("") + "…";
}

function redesign({ a, repo, ref, rounds }: CapDecision, print: Print): void {
  print(`redesign evidence for ${shown(ref)}:`);
  for (const row of rounds) {
    const details = [row.run_id, row.result, row.report, ...listed(row.evidence)];
    const texts = details.filter((value): value is string => typeof value === "string");
    print("  " + texts.map(clipped).join(" | "));
  }
  let action =
    "close or park the PR, keep the base behavior, and file a redesign issue with the round evidence";
  const last = rounds.at(-1);
  if (last !== undefined && truthy(last.run_id)) {
    const args = ["--event", "friction", "--repo", shown(repo), "--ref", shown(ref)];
    const receipt = orchCommand(
      a,
      "log",
      [...args, "--run-id", shown(last.run_id)],
      ["assets", "ledger"],
    );
    action += `; then run ${receipt} --note "redesign: $REDESIGN_REF"`;
  }
  print(ACTION + action);
}

function brief({ a, root, repo, ref, decision }: CapDecision, print: Print): void {
  const [base, head] = [shown(need(decision, "base")), shown(need(decision, "head"))];
  print(`review range: ${base}..${head} (full)`);
  print(BRIEF);
  const run = decision.worker_run;
  const where = ["--ref", shown(ref)];
  const dir = ["--repo-dir", shown(root)];
  if (truthy(run)) {
    const args = [...where, "--repo-name", shown(repo), ...dir, "--base", base, "--head", head];
    const retry = orchCommand(a, "review-round", [...args, "--run-id", shown(run)], FILES);
    const flags = '--reviewer "$REVIEWER" --implementer "$IMPLEMENTER"';
    const evidence = '--from-report "$REVIEW_REPORT" --evidence "$REVIEW_EVIDENCE"';
    print(`${ACTION}record that review with ${retry} ${flags} ${evidence}`);
    return;
  }
  const args = ["--final-review", "--role", "reviewer", ...where, "--repo", shown(repo), ...dir];
  const select = orchCommand(a, "select", [...args, "--run-id", "auto"], FILES);
  const flags = '--implementer "$IMPLEMENTER" --available "$AVAILABLE_MODELS"';
  print(`${ACTION}run ${select} ${flags} --complexity "$TASK_COMPLEXITY" --risk "$REVIEW_RISK"`);
}

/** `report_cap_decision`'s outcome: the decision's close, else the final review's verdict, else the decision. */
export function capOutcome(decision: Row, final: Row): unknown {
  const decided = need(decision, "decision");
  const cap = final.cap_decision;
  return decided === "close-and-redesign" ? decided : truthy(cap) ? cap : decided;
}

/** `report_cap_decision(...)` with the rounds given. */
export function reportCapDecision(input: CapDecision, print: Print): void {
  const outcome = capOutcome(input.decision, input.final);
  print(`review cap: ${shown(input.ref)}: ${shown(outcome)}`);
  if (outcome === "land") land(input, print);
  else if (outcome === "close-and-redesign") redesign(input, print);
  else if (outcome === "ask")
    print(
      `${ACTION}report it to the user with the round evidence and ask whether to land or close and redesign`,
    );
  else brief(input, print);
}

/** The identity router's `ensure_bundle(reader="cap")` fields the report reads. */
export interface CapBundle {
  /** `count_view.dedup_slots[*].latest_entry.run_id`. */
  readonly slotRuns: readonly unknown[];
  /** `bool(count_view.unresolved_slot_digests)`. */
  readonly unresolved: boolean;
  readonly lowerDisplayCount: number;
  /** A same item is a `verified_transfer`: the report names `snapshot.request.raw_ref`. */
  readonly transferred: boolean;
  readonly rawRef: unknown;
}

/** The pre-write cap history `(rounds, decision, final)` the report reads. */
export interface CapSnapshot {
  readonly rounds: readonly Row[];
  readonly decision: Row;
  readonly final: Row;
}

export interface RecordedCap {
  readonly a: LandArgs;
  readonly root: unknown;
  readonly repo: unknown;
  readonly ref: unknown;
  readonly n: number;
  readonly recorded: Row;
  readonly options: Row;
  readonly snapshot: CapSnapshot;
  /** `ensure_bundle(...)`; undefined is None. A read error throws `PyOSError` or `PyValueError`. */
  readonly bundle: () => CapBundle | undefined;
}

/** `report_recorded_cap(...)`: the round number to report, and whether the cap report printed. */
export function reportRecordedCap(
  input: RecordedCap,
  print: Print,
): { readonly number: number; readonly handled: boolean } {
  const { recorded, options } = input;
  const run = need(recorded, "run_id");
  const same = (row: Row) => sameRun(row.run_id, run);
  const earlier = input.snapshot.rounds;
  const rounds = earlier.some(same)
    ? earlier.map((row) => (same(row) ? recorded : row))
    : [...earlier, recorded];
  const counts = numberedRounds(rounds, options);
  const at = rounds.findIndex(same);
  let number = at < 0 ? input.n : (counts[at] ?? input.n);
  const bundle = input.bundle();
  if (bundle !== undefined && !bundle.slotRuns.some((slot) => sameRun(slot, run)))
    if (bundle.unresolved && !truthy(recorded.cap_decision))
      number = Math.max(number, bundle.lowerDisplayCount + 1);
  if (!truthy(recorded.cap_decision)) return { number, handled: false };
  if (!capRebaseReceipt(recorded)) {
    const limit = shown(need(options, "max_rounds"));
    print(`round: ${number + 1}/${limit} for ${shown(input.ref)} (final review)`);
  } else if (!truthy(recorded.finding_classes)) {
    print(ACTION + "review complete");
    return { number, handled: true };
  }
  const ref = bundle?.transferred === true ? bundle.rawRef : input.ref;
  const { a, root, repo } = input;
  const decision = input.snapshot.decision;
  reportCapDecision({ a, root, repo, ref, decision, final: recorded, options, rounds }, print);
  return { number, handled: true };
}

/** What `pending_correction(core, a, root, repo, ref, cycle)` reads; its hooks answer for the cycle. */
export interface PendingCorrection {
  readonly a: LandArgs;
  readonly root: string;
  readonly repo: string;
  readonly ref: string;
  /** The cycle's reserved slot. */
  readonly slot: Row;
  /** `project_cap(cycle.facts, selection)`: the action's value. */
  readonly action: (selection: unknown) => string;
  /** `updated_range_action(..., cycle.spend, base, head, selection_only=True)`. */
  readonly select: (base: string, head: string) => string;
  /** `_range_implementer(..., cycle.spend, base, head)`'s implementer; it throws `PyValueError`. */
  readonly implementer: (base: string, head: string) => unknown;
}

/** A value Python formats into the step: the port takes only a string. */
function word(value: unknown, name: string): string {
  if (typeof value !== "string") throw new Defer(`the correction step's ${name} is not a string`);
  return value;
}

/** The record and land-check commands for the bound worker, or why its implementer is unknown. */
function recordStep(input: PendingCorrection, base: string, head: string): string {
  const { a, root, repo, ref, slot } = input;
  let implementer: unknown;
  try {
    implementer = input.implementer(base, head);
  } catch (error) {
    if (error instanceof PyValueError) return error.message;
    throw error;
  }
  const common = ["--ref", ref, "--repo-dir", root, "--base", base, "--head", head];
  const worker = slot.worker_run;
  const identity = truthy(slot.selection)
    ? ["--selection", word(slot.selection, "selection")]
    : ["--run-id", word(worker, "worker"), "--reviewer", "$REVIEWER"];
  const reads = ["--from-report", "$REVIEW_REPORT", "--evidence", "$REVIEW_EVIDENCE"];
  const args = ["--repo-name", repo, ...common, ...identity];
  let record = orchCommand(
    a,
    "review-round",
    [...args, "--implementer", word(implementer, "implementer"), ...reads],
    FILES,
  );
  for (const name of ["REVIEWER", "REVIEW_REPORT", "REVIEW_EVIDENCE"])
    record = record.replaceAll(`'$${name}'`, `"$${name}"`);
  const risk = optStr(a, "risk");
  const range = [
    "--base",
    base,
    "--head",
    head,
    "--risk",
    risk === undefined || risk === "" ? "high" : risk,
  ];
  const check = orchCommand(
    a,
    "land-check",
    ["--repo", root, "--repo-name", repo, "--ref", ref, ...range],
    FILES,
  );
  return `worker ${shellQuote(word(worker, "worker"))}; run ${record}; run ${check}`;
}

/**
 * `pending_correction(...)` as `decide` calls it, with the cycle unchanged (`decide` replaces its
 * `changed` with False): the step the active slot needs next.
 */
export function pendingCorrection(input: PendingCorrection): string {
  const { a, root, ref, slot } = input;
  const base = word(need(slot, "base"), "base");
  const head = word(need(slot, "head"), "head");
  const selection = slot.selection;
  const action = input.action(selection);
  if (action === "recover") return input.select(base, head);
  if (action === "dispatch") {
    const chosen = word(selection, "selection");
    const common = ["--ref", ref, "--repo-dir", root, "--base", base, "--head", head];
    const args = [
      "--final-review",
      ...common,
      "--selection",
      chosen,
      "--observed",
      chosen + ".json",
    ];
    return "run " + orchCommand(a, "dispatch-check", args, FILES);
  }
  if (action === "continue" || action === "redesign")
    return "rerun land-check for the recorded final verdict";
  return recordStep(input, base, head);
}
