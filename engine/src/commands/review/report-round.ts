// The report after a review round is recorded: _report_review_round in
// orch_review_identity_reporting.py and _finish_recording in orch_review_rounds.py. The
// compare_projection advisories read project_review, which takes the action branches below, so only
// its attempt can disagree with the active action. The gate, the identity router, the retry command
// and the escalation threshold (the assets parser reads `5.0` as an int) are inputs.
import { preference } from "../../core/assets.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { commandRef, optStr } from "../landing/command.ts";
import type { LandArgs } from "../landing/command.ts";
import { PyOSError, PyValueError } from "../landing/forge/errors.ts";
import { reviewOutcome } from "./outcome.ts";
import type { ReviewOptions, ReviewOutcome } from "./outcome.ts";
import { truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { reportRecordedCap } from "./report-cap.ts";
import type { CapBundle, CapSnapshot } from "./report-cap.ts";
import {
  ACTION,
  capAction,
  capCommand,
  followupDisposition,
  projectedTotals,
} from "./report-lines.ts";
export { capCommand };
import type { Print } from "./report-lines.ts";
import * as text from "./report-lines.ts";
import { direct, held } from "./report-text.ts";
import type { Out } from "./report-text.ts";
import { need, pyEquals, PythonRaises } from "./values.ts";

const COUNTEREXAMPLE =
  "advisory: for each reviewer-prescribed rule, add a missing counterexample test using a real " +
  "input that the wrong rule would accept or reject";
const MISMATCH =
  "advisory: decision projection mismatch; compare the gate story with the active action";
const UNAVAILABLE = "advisory: decision projection unavailable; retry on the next run";

export interface RoundPort {
  readonly print: Print;
  /** Runs a gate call once the lines before it reach the writer: the round's held output, else at once. */
  readonly write?: Out["write"];
  /** `gate.inputs = inputs`, then `gate.hold(reason)`, which records it; the report prints the action. */
  readonly hold: (reason: string, inputs: Row) => void;
  /** `gate.inputs = inputs`, then `gate.passed(manual=manual)`. */
  readonly passed: (inputs: Row, manual?: string) => void;
  /** `retry(recorded, (), fix=True)`. */
  readonly fixRetry: (row: Row) => string;
  /** The identity router's `observe_decision(core, "review_reporting", active_allow=...)`. */
  readonly observe: (activeAllow: boolean) => void;
}

/** `(ci_lines, failed_checks, ci_fixes)`. */
export interface Ci {
  readonly lines: readonly string[];
  readonly failed: readonly string[];
  readonly fixes: readonly string[];
}

export interface RoundReport {
  readonly a: LandArgs;
  readonly selfLimit: number;
  readonly ref: string;
  readonly n: number;
  readonly recorded: Row;
  readonly options: ReviewOptions & Row;
  /** The row the gate fingerprints as `review`. */
  readonly row: Row;
  /** `_finding_total`, `_selected_rung` (None without a snapshot) and `escalation.findings`. */
  readonly total: number;
  readonly rung: string | undefined;
  readonly threshold: number;
  readonly ci: Ci;
  /** A fix round with `review.counterexample_advisory` at warn. */
  readonly counterexample: boolean;
  readonly assets: YamlMap;
}

function selfReview({ a, n, selfLimit, ref }: RoundReport, print: Print): number {
  print(`self-review: ${n}/${selfLimit} for ${ref}`);
  const description = text.undiscovered(a) ? "cross-family review" : "independent review";
  print(
    ACTION +
      (n >= selfLimit
        ? `stop self-review; request the ${description}`
        : `continue self-review if needed or request the ${description}`),
  );
  return 0;
}

/** The round, family, range, resolved and CI lines, then the red-CI advisory and its actions. */
function preamble(input: RoundReport, port: RoundPort): { ciRetry?: string; ciAction?: string } {
  const { a, n, ref, recorded, options, ci } = input;
  const { print } = port;
  print(`round: ${n}/${options.max_rounds} for ${ref}`);
  text.printFamilies(a, recorded, print);
  text.printReviewRange(recorded, print);
  if (truthy(recorded.resolves)) print(text.resolvedLine(recorded.resolves));
  for (const line of ci.lines) print(line);
  if (recorded.result !== "clean" || ci.failed.length === 0) return {};
  if (preference(input.assets, "review.warn_red_ci_on_clean") === false) return {};
  const failures = ci.failed.join(", ");
  const head = text.headOf(recorded);
  print(`advisory: clean review at ${head} has failed checks: ${failures}`);
  return text.ciActions(failures, head, port.fixRetry(recorded), optStr(a, "forge_state"));
}

/** The nonblocking action: record the disposition in the PR body, then run land-check. */
function dispose(input: RoundReport, passed: (manual?: string) => void): string {
  const { a, ref, recorded, options } = input;
  const { counts, accepted, issues, accepts } = projectedTotals(recorded, options);
  passed(accepts && truthy(counts["accepted-risk"]) ? "override" : undefined);
  const command = text.disposeCommand(a, ref, recorded);
  const disposed = followupDisposition(issues, accepted, options);
  return `${disposed} in the PR body for ${ref}, then run ${command} --risk "$REVIEW_RISK"`;
}

/** The action for a clean, classify, continue or redesign outcome. */
function settledAction(input: RoundReport, outcome: Exclude<ReviewOutcome, "nonblocking">) {
  const { a, n, ref, options } = input;
  if (outcome === "redesign") return text.redesignAction(a, ref);
  if (outcome === "clean") return "review complete";
  if (outcome === "classify")
    return "classify remaining findings and rerun review-round with --finding-class and the same --run-id";
  const last = n === options.max_rounds - 1 ? `; ${text.LAST_FIX_ROUND}` : "";
  return "fix the findings and re-review the delta" + last;
}

/** `_report_review_round(...)`. */
export function reportReviewRound(input: RoundReport, port: RoundPort): number {
  const { a, n, ref, recorded, options, ci, total, threshold } = input;
  const { print } = port;
  if (truthy(a.self_review)) return selfReview(input, print);
  const { ciRetry, ciAction } = preamble(input, port);
  const outcome = reviewOutcome(recorded, n, {
    max_rounds: options.max_rounds,
    stop_on_regression: options.stop_on_regression,
    after_cap_blocking: options.after_cap_blocking,
    block_followups_before_cap: options.block_followups_before_cap,
    round_counting: options.round_counting,
    block_other_in_delta: options.block_other_in_delta,
  });
  port.observe(outcome === "clean");
  const escalation = (action: string) =>
    outcome !== "clean" && (outcome === "redesign" || total >= threshold)
      ? action +
        text.escalateStep(commandRef(a, ref), input.rung, total, threshold, [a.repo_dir, a.repo])
      : action;
  const withCiFixes = (action: string) =>
    (outcome === "redesign" ? [action, ...ci.fixes] : [...ci.fixes, action]).join("; ");
  const observe = () => {
    if (!Object.hasOwn(recorded, "run_id")) return print(UNAVAILABLE);
    if (!pyEquals(recorded.run_id, a.run_id)) print(MISMATCH);
    if (input.counterexample) print(COUNTEREXAMPLE);
  };
  const inputs = { review: input.row, options, round: n };
  const settled = outcome === "clean" || outcome === "nonblocking";
  if (truthy(recorded.candidate_sha256) && outcome === "clean") {
    observe();
    const action = text.commitAction(a, truthy(a.repo_dir) ? a.repo_dir : ".", recorded);
    port.hold("dirty-range", inputs);
    print(ACTION + action);
    return 0;
  }
  if (n >= options.max_rounds && (ciAction !== undefined || truthy(recorded.dirty) || !settled)) {
    port.hold(
      ciAction !== undefined ? "ci-failed" : truthy(recorded.dirty) ? "dirty-range" : outcome,
      inputs,
    );
    const action = capAction(a, ref, need(recorded, "repo"), options, a.repo_dir);
    observe();
    print(ACTION + (ciRetry === undefined ? action : `${ciRetry}; if they still fail, ${action}`));
    return 0;
  }
  if (truthy(recorded.dirty) && settled) {
    const action = "review the committed range from a clean tree before landing";
    const next = ciAction === undefined ? escalation(action) : `${action}; ${ciAction}`;
    observe();
    port.hold("dirty-range", inputs);
    print(ACTION + withCiFixes(next));
    return 0;
  }
  if (outcome === "nonblocking") {
    const action = dispose(input, (manual) => port.passed(inputs, manual));
    observe();
    print(ACTION + withCiFixes(action));
    return 0;
  }
  const action = settledAction(input, outcome);
  if (outcome === "clean") port.passed(inputs);
  else port.hold(outcome, inputs);
  observe();
  print(ACTION + withCiFixes(ciAction ?? escalation(action)));
  return 0;
}

export interface Finish extends Omit<RoundReport, "counterexample"> {
  readonly root: unknown;
  readonly repo: unknown;
  /** `_report_inputs`'s snapshot; undefined is None. */
  readonly snapshot: CapSnapshot | undefined;
  readonly fixRound: boolean;
  readonly bundle: () => CapBundle | undefined;
}

/**
 * `_finish_recording(...)`: the cap report when the row records a cap decision, else the round's.
 * Its lines and gate calls are held in order until it ends, so a report that defers printed and
 * recorded nothing (see `held`).
 */
export function finishRecording(input: Finish, port: RoundPort): number {
  const out =
    port.write === undefined ? direct(port.print) : { ...direct(port.print), write: port.write };
  return held(out, (report) =>
    finished(input, {
      ...port,
      print: report.print,
      hold: (reason, inputs) => report.write(() => port.hold(reason, inputs)),
      passed: (inputs, manual) => report.write(() => port.passed(inputs, manual)),
      observe: (allow) => report.write(() => port.observe(allow)),
    }),
  );
}

function finished(input: Finish, port: RoundPort): number {
  const { a, root, repo, ref, recorded, options, snapshot, bundle } = input;
  const advisory = preference(input.assets, "review.counterexample_advisory");
  const counterexample = input.fixRound && (advisory === undefined ? "warn" : advisory) === "warn";
  let n = input.n;
  if (!truthy(a.self_review)) {
    if (snapshot === undefined) throw new PythonRaises("cannot unpack None");
    try {
      const capped = { a, root, repo, ref, n, recorded, options, snapshot, bundle };
      const { number, handled } = reportRecordedCap(capped, port.print);
      if (handled) return 0;
      n = number;
    } catch (error) {
      if (!(error instanceof PyOSError || error instanceof PyValueError)) throw error;
      port.print(ACTION + "restore ledger access before reading review findings");
      return 1;
    }
  }
  return reportReviewRound({ ...input, n, counterexample }, port);
}
