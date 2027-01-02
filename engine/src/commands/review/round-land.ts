// Composable `review-round --land` hook (`orch_review_land.py`): validate args, record review,
// evaluate landability, and invoke `land-check` in-process or report structured status.
import { preference } from "../../core/assets.ts";
import { strip } from "../../core/yaml.ts";
import { landCheckCommand, optStr, type LandArgs } from "../landing/command.ts";
import { forgeRef, parseForgeItem } from "../landing/forge-item.ts";
import { deferralReason } from "../shared/result.ts";
import { reviewOutcome, type ReviewOutcome } from "./outcome.ts";
import { truthy, type Row } from "./projection.ts";
import type { Finish } from "./report-round.ts";
import type { Held, Out } from "./report-text.ts";

export interface LandValidation {
  readonly rc: number;
  readonly line: string;
}
export interface LandCheckRun {
  readonly rc: number;
  readonly lastReason: string | undefined;
}
export interface LandPrecheck {
  readonly a: Row;
  readonly path: string;
  readonly repoDir: string;
  readonly ref: string;
  readonly record: Row;
  readonly assets: Parameters<typeof preference>[0];
}
export interface LandFinishInput {
  readonly finish: Omit<Finish, "bundle"> & { readonly path: string };
  readonly retries: {
    readonly retry: (review: Row, runs: readonly string[]) => string;
    readonly fixRetry: (row: Row) => string;
  };
  readonly runFinish: (out: Out) => LandCheckRun;
  readonly runLandCheck: (
    args: Record<string, unknown>,
    print: (l: string) => void,
  ) => LandCheckRun;
  readonly out: Held;
}

const INVALID_ROUND_LINE =
  "action: --land requires an independent review round; remove --land or record the review round first";
const ADAPTER_REQUIRED_LINE =
  "held:adapter-required: --land requires --adapter ADAPTER; " +
  "action: rerun the original review-round command with --adapter ADAPTER (or omit --land to record only)";
const NON_INDEPENDENT = ["self_review", "brief", "text_only", "cap", "close_and_redesign"];
const ACTION_SEPARATORS: readonly string[] = ["; retry with ", "; rerun ", "; run "];

function splitOnce(text: string, sep: string): readonly [string, string] | undefined {
  const at = text.indexOf(sep);
  return at < 0 ? undefined : [text.slice(0, at), text.slice(at + sep.length)];
}

function splitCapturedLines(printed: readonly string[]): string[] {
  const out: string[] = [];
  for (const entry of printed) {
    for (const part of entry.replaceAll("\r\n", "\n").replaceAll("\r", "\n").split("\n"))
      out.push(part);
  }
  return out;
}

export function supportsMergeLand(a: LandArgs, admitted: boolean): boolean {
  if (a.land !== true || a.merge_from === undefined || a.merge_from === null) return true;
  return admitted && typeof a.ref === "string" && parseForgeItem(a.ref) !== undefined;
}

/** `orch_review_land.validate_land_args`: `--land` needs an independent round and an adapter. */
export function validateLandArgs(a: LandArgs): LandValidation | undefined {
  if (a.land !== true) return undefined;
  if (NON_INDEPENDENT.some((flag) => truthy(a[flag]))) return { rc: 1, line: INVALID_ROUND_LINE };
  const adapter = optStr(a, "adapter");
  if (adapter === undefined || adapter === "") return { rc: 3, line: ADAPTER_REQUIRED_LINE };
  return undefined;
}

/** `orch_review_land._extract_detail_and_action`: parse detail and action from captured lines. */
export function extractDetailAndAction(
  lines: readonly string[],
  fallbackAction: string,
): readonly [string, string] {
  if (lines.length === 0) return ["landing held", fallbackAction];
  const last = lines[lines.length - 1] ?? "";
  if (last.startsWith("held: ")) {
    const pair = splitOnce(last.slice("held: ".length), "; action: ");
    if (pair !== undefined) return [strip(pair[0]), strip(pair[1])];
  }
  if (last.startsWith("action: ")) {
    let body = strip(last.slice("action: ".length));
    if (body.startsWith("hold landing; ")) body = body.slice("hold landing; ".length);
    for (const sep of ACTION_SEPARATORS) {
      const pair = splitOnce(body, sep);
      if (pair !== undefined) return [strip(pair[0]), strip(pair[1])];
    }
    return [body, fallbackAction];
  }
  return [strip(last), fallbackAction];
}

/** `orch_review_land._emit_hold`: emit prefix lines and final `waiting_checks:` or `held:` line. */
export function emitHold(
  lines: readonly string[],
  reason: string,
  detail: string,
  action: string,
  print: (line: string) => void,
): number {
  for (const line of lines) print(line);
  const tag =
    reason === "checks-pending" || detail.includes("wait for required checks")
      ? "waiting_checks"
      : `held:${reason}`;
  print(`${tag}: ${detail}; action: ${action}`);
  return 3;
}

interface Landability {
  readonly outcome: ReviewOutcome;
  readonly warnCi: boolean;
  readonly landable: boolean;
}

function evaluateLandability(finish: LandFinishInput["finish"]): Landability {
  const { recorded, n, options, ci, assets } = finish;
  const outcome = reviewOutcome(recorded, n, {
    max_rounds: options.max_rounds,
    stop_on_regression: options.stop_on_regression,
    after_cap_blocking: options.after_cap_blocking,
    block_followups_before_cap: options.block_followups_before_cap,
    round_counting: options.round_counting,
    block_other_in_delta: options.block_other_in_delta,
  });
  const warnCi =
    recorded.result === "clean" &&
    ci.failed.length > 0 &&
    preference(assets, "review.warn_red_ci_on_clean") !== false;
  const settled = outcome === "clean" || outcome === "nonblocking";
  const atCapBlock = n >= options.max_rounds && (warnCi || truthy(recorded.dirty) || !settled);
  const landable =
    !truthy(recorded.unexecuted) &&
    !truthy(recorded.dirty) &&
    !truthy(recorded.candidate_sha256) &&
    !warnCi &&
    !atCapBlock &&
    settled;
  return { outcome, warnCi, landable };
}

function optOrNull(a: LandArgs, key: string): string | null {
  return optStr(a, key) ?? null;
}
function resolveLandTarget(a: LandArgs, ref: string): string | null {
  const raw = optStr(a, "target");
  if (raw !== undefined && raw !== "") return raw;
  const parsed = parseForgeItem(ref);
  return parsed === undefined ? null : forgeRef(parsed);
}
function resolveLandRisk(a: LandArgs, recorded: Row): unknown {
  const argRisk = optStr(a, "risk");
  return argRisk !== undefined && argRisk !== ""
    ? argRisk
    : truthy(recorded.risk)
      ? recorded.risk
      : "low";
}

function buildLandArgs(finish: LandFinishInput["finish"]): Record<string, unknown> {
  const { a, path, root, repo, ref, recorded } = finish;
  const adapter = optOrNull(a, "adapter");
  const hasAdapter = adapter !== null && adapter !== "";
  return {
    cmd: "land-check",
    plan: false,
    status: false,
    ref,
    risk: resolveLandRisk(a, recorded),
    repo: root,
    repo_name: repo,
    base: recorded.base ?? null,
    head: recorded.head ?? null,
    available: optOrNull(a, "available"),
    ledger: path,
    assets: optOrNull(a, "assets"),
    catalog: optOrNull(a, "catalog"),
    now: optOrNull(a, "now"),
    adapter,
    forge_state: hasAdapter ? null : optOrNull(a, "forge_state"),
    target: hasAdapter ? resolveLandTarget(a, ref) : null,
    write_receipt: null,
    receipt: null,
    operation: hasAdapter ? "merge" : null,
    wait_checks: a.wait_checks === true,
    retry_removed: null,
    queue_confirmation: null,
    merge_method: optOrNull(a, "merge_method"),
    attestation: optOrNull(a, "attestation"),
    clear_followup: null,
    entry: null,
    full: a.full === true,
    current_harness: optOrNull(a, "current_harness"),
    ...(typeof a.merge_from === "string" ? { _merge_run: recorded.run_id } : {}),
    _checkout_option: true,
    _identity_checkout: root,
    _repo_spelling: root,
  };
}

function finishHoldReason(last: string | undefined, warnCi: boolean, rec: Row, out: ReviewOutcome) {
  if (last !== undefined && last !== "") return last;
  return warnCi ? "ci-failed" : truthy(rec.dirty) ? "dirty-range" : out;
}

function emitDeferredLand(
  preLines: readonly string[],
  why: string,
  landArgs: Record<string, unknown>,
  print: (line: string) => void,
): number {
  for (const line of preLines) print(line);
  return emitHold(
    [],
    "landing-hold",
    `in-process landing check deferred (${why})`,
    landCheckCommand(landArgs),
    print,
  );
}

/** `orch_review_land.finish_and_land`: report review and, when landable, invoke `land-check`. */
export function finishAndLand(input: LandFinishInput): number {
  const { finish, retries, runFinish, runLandCheck, out } = input;
  const { recorded } = finish;
  const { outcome, warnCi, landable } = evaluateLandability(finish);
  const rawFinish: string[] = [];
  const { rc, lastReason } = runFinish({
    print: (line) => void rawFinish.push(line),
    write: out.write,
  });
  const lines = splitCapturedLines(rawFinish);
  if (rc !== 0 || !landable) {
    const reason = finishHoldReason(lastReason, warnCi, recorded, outcome);
    const fb =
      outcome === "continue" || outcome === "classify"
        ? retries.fixRetry(recorded)
        : retries.retry(recorded, []);
    const [detail, action] = extractDetailAndAction(lines, fb);
    return emitHold(lines.slice(0, -1), reason, detail, action, out.print);
  }
  out.commit();
  const preLines = lines.slice(0, -1);
  const lastFinish = lines[lines.length - 1];
  if (outcome === "nonblocking" && lastFinish !== undefined && lastFinish.startsWith("action: "))
    preLines.push("advisory: " + lastFinish.slice("action: ".length));
  const landArgs = buildLandArgs(finish);
  const rawLand: string[] = [];
  let land: LandCheckRun;
  try {
    land = runLandCheck(landArgs, (line) => void rawLand.push(line));
  } catch (error) {
    const why = deferralReason(error);
    if (why === undefined) throw error;
    return emitDeferredLand(preLines, why, landArgs, out.print);
  }
  for (const line of preLines) out.print(line);
  const landLines = splitCapturedLines(rawLand);
  const lastLand = landLines[landLines.length - 1];
  if (land.rc === 0 && (lastLand === "queued" || lastLand === "merged")) {
    for (const line of landLines) out.print(line);
    return 0;
  }
  const landReason =
    land.lastReason !== undefined && land.lastReason !== ""
      ? land.lastReason
      : land.rc === 0
        ? "not-landed"
        : "landing-hold";
  const [detail, action] = extractDetailAndAction(landLines, landCheckCommand(landArgs));
  return emitHold(landLines.slice(0, -1), landReason, detail, action, out.print);
}
