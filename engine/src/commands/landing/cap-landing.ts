// `landing_recovery` (orch_review_cap.py) over the landing's ledger snapshot (#617).
// Unreadable evidence defers before the reviews lock.

import * as rev from "../review/entry.ts";
import { capCmd, patchHold, projectCapHistory } from "../review/node-cap-step.ts";
import { shellQuote, PyValueError } from "../review/node-round-adapters.ts";
import { Defer, defer, preference } from "../review/node-round-helpers.ts";
import { committedCandidate, afterRebase, recoverCycle } from "./cap-cycle.ts";
import { strict } from "./delta-ranges.ts";
import * as ld from "./entry.ts";
import { observeClaim, nodeReviewEvidence, type RC, transfersSet } from "./node-reviews.ts";
import { probeReplay } from "./replay-probe.ts";
import { suspiciousRepo } from "./review-linked-gate.ts";

type Row = rev.Row;
type Emit = (line: string) => void;
type Outcome = Readonly<{
  stopped: number | null;
  recovery: string | null;
  final: ld.FinalRange | null;
}>;
type Hold = (reason: string, action: string, record?: boolean) => Outcome;
type Stop = (reason: string, action: string) => Outcome;
type Observed = readonly [string | undefined, string | undefined];

const { truthy, deltaBlocksCapLanding } = rev;
const OPEN: Outcome = { stopped: null, recovery: null, final: null };
const LOST_SPEND =
  "restore the ordinary review that exhausted max_rounds with its full range and implementer, then retry";
const NO_HEAD = ' --head "$REVIEW_HEAD" with the current PR SHA';
const HOLD_REASONS = new Map<unknown, string>([
  ["ask", "post-cap-policy-hold"],
  ["close-and-redesign", "close-and-redesign"],
]);
const REVIEW_NEEDED = "cap-reached-final-review-needed";

/** Every cap key match counts, whatever its label: `PR-7`, `demo#7` and the canonical ref share a cap. */
function history(rc: RC, emit: Emit): rev.CapHistory {
  const { repo, ref, aliases } = rc.pol.lp;
  const key = rev.capRefKey(ref);
  const scoped: rev.Positioned<number>[] = [];
  for (const [pos, raw] of rc.entries ?? defer("cap ledger snapshot")) {
    const event = raw.get("event");
    if (event !== "review-round" && event !== "review-cap") continue;
    observeClaim(emit, rc.pol.lp, raw, "cap");
    if (
      ld.aliasRepo(raw.get("repo"), aliases) !== repo ||
      (rev.capRefKey(raw.get("ref")) !== key &&
        (rc.planRef === undefined || raw.get("ref") !== rc.planRef))
    )
      continue;
    scoped.push([pos, rev.reviewRow(raw)]);
  }
  const dispositions = () => {
    const rows: Row[] = [];
    for (const [, raw] of rc.entries ?? [])
      if (raw.get("event") === "ReviewFindingAdjudicated") rows.push(rev.reviewRow(raw));
    return rows;
  };
  try {
    return projectCapHistory(scoped, undefined, dispositions);
  } catch (error) {
    if (error instanceof PyValueError) return defer("cap adjudication history");
    throw error;
  }
}

/** `coordinates` (orch_review_correction.py) read the PR range; anything it would refuse defers. */
function checkCoordinates(rc: RC) {
  const { target, missingPrHead } = rc.pre.li;
  const git = strict(rc.git);
  const [head = "", supplied = ""] = [ld.optStr(rc.a, "head"), ld.optStr(rc.a, "base")];
  const known = rev.isCommitSha(head) && !missingPrHead && target.kind !== "head";
  const readable = target.fresh && target.error === "" && target.rangeError === "" && !target.moved;
  const base = known && readable ? rev.uniqueMergeBase(git, target.tip ?? "", head) : undefined;
  const same = () => rev.isCommitSha(supplied) && rev.uniqueMergeBase(git, supplied, head) === base;
  if (base === undefined || base === head || (supplied !== "" && !same()))
    return defer("cap correction coordinates");
  return { base, head };
}

const options = (rc: RC) => rc.pol.lp.options as unknown as rev.ReviewOptions;
const counting = (rc: RC): string => options(rc).round_counting ?? "patch";
const numbered = (rounds: readonly Row[], rc: RC): number[] =>
  rev.numberedRounds(rounds, { round_counting: counting(rc) });

const FULL = "requires a full clean independent review";
const WRONG_BASE = "review base differs from the landing base";
const rangeDiff = (row: Row) =>
  ["scope", "old_base", "old_head"].some((k) => Object.hasOwn(row, k));

function independent(row: Row) {
  return (
    row.dirty === true &&
    row.result === "clean" &&
    row.role === "reviewer" &&
    !truthy(row.resolves) &&
    !truthy(row._implementer_run) &&
    !truthy(row.cap_decision) &&
    !Object.hasOwn(row, "delta_from") &&
    !rangeDiff(row)
  );
}

function stagedMismatch(rc: RC, row: Row, base: string, head: string) {
  const committed = committedCandidate(rc, base, head);
  if (!committed) return "expected a single parent for the landing commit";
  const { tree, parent, digest } = committed;
  if (row.base !== base) return WRONG_BASE;
  if (row.candidate_parent === head) return "recorded at the landing head instead of its parent";
  if (row.candidate_parent !== parent)
    return "commit parent differs from the reviewed checkout HEAD";
  if (row.head !== tree) return "committed tree differs from the reviewed tree";
  if (row.candidate_sha256 !== digest) return "content digest differs from the review";
  return independent(row) && !truthy(row.finding_classes) ? null : FULL;
}

function manifestMismatch(rc: RC, row: Row, base: string, head: string) {
  if (rc.git(["--no-replace-objects", "merge-base", "--is-ancestor", base, head]).code !== 0)
    return "landing base is not an ancestor of landing head";
  const digest = rev.committedManifest(rc.pre.repoDir, base, head, rc.o.env);
  if (row.base !== base) return WRONG_BASE;
  if (row.head === head) return "recorded at the landing head";
  if (!rev.validDigest(row.candidate_manifest_sha256) || !rev.reviewRowShape(row))
    return "malformed candidate manifest";
  const counts = truthy(row.finding_classes) ? row.finding_classes : {};
  const allowed = (key: string) => rev.REVIEW_NONBLOCKING_CLASSES.some((kind) => kind === key);
  if (
    !independent(row) ||
    Object.hasOwn(row, "unexecuted") ||
    !rev.isMap(counts) ||
    Object.keys(counts).some((k) => !allowed(k))
  )
    return FULL;
  return digest === row.candidate_manifest_sha256
    ? null
    : "committed tree differs from the reviewed working tree";
}

function limitCandidate(rc: RC, row: Row, [base, head]: Observed, emit: Emit): Row {
  const staged = truthy(row.candidate_sha256);
  if (
    base === undefined ||
    head === undefined ||
    (!staged && !truthy(row.candidate_manifest_sha256))
  )
    return row;
  const reason = staged
    ? stagedMismatch(rc, row, base, head)
    : manifestMismatch(rc, row, base, head);
  if (!reason) return { ...row, head, dirty: false, ...(!staged ? { _manifest_bound: true } : {}) };
  emit((staged ? "candidate" : "manifest") + " not applied: " + reason);
  return row;
}

/** The round that reached the limit, when its clean review covers the landing range. */
function limitRun(rounds: readonly Row[], rc: RC, limit: number, observed: Observed, emit: Emit) {
  const counts = numbered(rounds, rc);
  const prior = rounds.findLast((r, i) => counts[i] === limit && !truthy(r.cap_decision)) ?? {};
  const last = limitCandidate(rc, prior, observed, emit);
  const [base, head] = observed;
  const run = rev.runKey(last.run_id);
  const clean = last.result === "clean" && last.dirty === false;

  if (
    counts.at(-1) !== limit ||
    run === undefined ||
    !clean ||
    deltaBlocksCapLanding(last, rounds, [base, head]) ||
    rangeDiff(last) ||
    base === undefined ||
    head === undefined ||
    last.base !== base ||
    last.head !== head
  )
    return undefined;
  return run;
}

// Check merge attributes before a writing replay. A negative content probe cannot
// distinguish a changed patch from an ORT resolution and never decides the verdict.
function probeUpdate(
  git: rev.Git,
  old: ld.FinalRange,
  base: string,
  head: string,
  author: unknown,
) {
  if (base === old.base || ![old.base, old.head, base, head].every(rev.isCommitSha)) return;
  const from = rev.uniqueMergeBase(git, old.base, old.head);
  const to = rev.uniqueMergeBase(git, base, head);
  if (
    from === undefined ||
    to === undefined ||
    from === to ||
    git(["merge-base", "--is-ancestor", from, to]).code !== 0
  )
    return;
  if (typeof author !== "string") defer("cap author name");
  probeReplay(
    git,
    { base: from, head: old.head },
    { base: to, head },
    { allowUnionConflict: true },
  );
}

/** A final `land` counts on its own range. Later commits need the recovery the patch allows. */
function landed({ rc, seen, ref, stop, command }: Cap, observed: Observed): Outcome {
  const { final } = seen;
  const { li, repoDir: root } = rc.pre;
  const head = observed[1];
  let base = observed[0] ?? li.localTip ?? undefined;
  if (head === undefined) {
    const retry = ld.landCheckCommand(rc.a, [], ["head"]);
    return stop("post-cap-head-missing", "run " + retry + NO_HEAD);
  }
  if (li.targetTip !== null && li.targetTip !== "") {
    base = rev.uniqueMergeBase(strict(rc.git), li.targetTip, head);
    if (base === undefined) {
      const fetch = ["git", "-C", root, "fetch", "--all"].map(shellQuote).join(" ");
      const action = `run ${fetch} and restore a unique merge base`;
      return stop("post-cap-merge-base-unavailable", action);
    }
  }
  const range = { base: String(final.base), head: String(final.head) };
  if (base === undefined || (base === range.base && head === range.head))
    return { stopped: null, recovery: null, final: range };
  const env = rc.o.env;
  const git = rev.reviewGit(rc.exec, { cwd: root, env, keepEnv: Object.keys(env) });
  const target = { a: rc.a, root, repo: rc.pol.lp.repo ?? "", env, git };
  if (base !== range.base && rev.uniqueMergeBase(git, range.head, base) === range.head) {
    const action = patchHold(target, ref, final, base, head);
    if (action !== undefined) return stop("post-cap-base-includes-reviewed-head", action);
  }
  probeUpdate(git, range, base, head, final.implementer);
  const result = afterRebase(rc, git, ref, seen, base, head, command);
  return result
    ? stop(result.reason, result.action)
    : { stopped: null, recovery: null, final: { base, head } };
}

type Cap = Readonly<{
  rc: RC;
  seen: rev.CapHistory;
  ref: string;
  limit: number;
  hold: Hold;
  stop: Stop;
  /** `run review-round --cap …` for this item. */
  command: (...extra: string[]) => string;
}>;
const some = (row: Row) => Object.keys(row).length > 0;

function context(rc: RC, seen: rev.CapHistory, count: number, emit: Emit): Cap {
  const { a, pre } = rc;
  const { repo, ref: fallback } = rc.pol.lp;
  const limit = options(rc).max_rounds;
  const ref = String(rev.recordedRef(seen.rounds, seen.decision, fallback));
  const hold: Hold = (reason, action, record = true) => {
    const detail = `reason=${reason} rounds=${count}/${limit}`;
    const stopped = pre.gate.hold("review-cap", action, record, emit, detail);
    return { stopped, recovery: null, final: null };
  };
  const stop: Stop = (reason, action) => hold(reason, ld.HOLD + action);
  const command = (...extra: string[]) => "run " + capCmd(a, ref, repo, pre.repoDir, ...extra);
  return { rc, seen, ref, limit, hold, stop, command };
}

/** The command that settles the cap; a pending final review on another base first pins the range. */
function pendingCommand({ rc, seen, command }: Cap, correcting: boolean): string {
  const { a } = rc;
  const { decision, final } = seen;
  const ranged = () => command("--base", String(a.base), "--head", String(a.head));
  if (correcting) return ranged();
  if (!some(final) && decision.decision === "final-review") {
    const pinned = truthy(decision.worker_run) || !truthy(a.head) || !truthy(a.base);
    if (!pinned && !Object.hasOwn(decision, "base")) defer("cap final range");
    if (!pinned && a.base !== decision.base) return ranged();
  }
  const { decision: state } = decision;
  const asks = (truthy(state) ? state : rc.pol.lp.options["on_cap"]) === "ask";
  return command() + (asks ? ", then report it to the user with the evidence" : "");
}

/** The limit is spent and no decision has a verdict: only the limit round itself may still land. */
function undecided(cap: Cap, pending: string, observed: Observed, emit: Emit): Outcome {
  const { rc, seen, limit } = cap;
  const run = limitRun(seen.rounds, rc, limit, observed, emit);
  // Python leaves a generated checkout name out of the gate history until a decision exists.
  const generated = suspiciousRepo(ld.repoKey(rc.pre.repoDir));
  if (generated && seen.rounds.some((r) => truthy(r.cap_decision)))
    defer("cap identity projection");
  if (run !== undefined) {
    rc.a._limit_run = run;
    return { stopped: null, recovery: pending, final: null };
  }
  if (generated) {
    const stopped = rc.pre.gate.hold("review-evidence", ld.HOLD + pending, false, emit);
    return { stopped, recovery: null, final: null };
  }
  const finalReview = rc.pol.lp.options["on_cap"] === "final-review";
  return cap.stop(finalReview ? REVIEW_NEEDED : "cap-decision-needed", pending);
}

const settleVerdict = (cap: Cap, final: Row, observed: Observed): Outcome =>
  cap.seen.rounds.every((r) => r.cap_decision !== "close-and-redesign") &&
  final.cap_decision === "land"
    ? landed({ ...cap, seen: { ...cap.seen, final } }, observed)
    : cap.stop("final-review-failed", cap.command("--close-and-redesign"));

/** Runs for every ledger snapshot before the lock (`checkCap`), then again for the decision. */
export function capLandingRecovery(rc: RC, emit: Emit): Outcome {
  const { lp } = rc.pol;
  const seen = history(rc, emit);
  const { rounds, decision } = seen;
  let { final } = seen;
  const { max_rounds } = options(rc);
  const budget = rev.ordinaryBudget(rounds, { max_rounds, round_counting: counting(rc) });
  const decided = some(decision);
  if (!decided && !budget.capped) return OPEN;
  // Python reports the legacy label's identity difference beside the cap.
  if (lp.legacyItem) defer("cap legacy association");
  if (transfersSet(preference(lp.approvalAssets, "review.repo_transfers")))
    defer("cap repository transfer");
  const cap = context(rc, seen, budget.count, emit);
  const state = decision.decision ?? null;
  const reviews = state === null || state === "final-review";
  const correcting = reviews && rev.correctionEnabled(lp.options);
  if (correcting) {
    const current = checkCoordinates(rc);
    const counts = numbered(rounds, rc);
    const spend =
      rounds.find((r, i) => (counts[i] ?? 0) >= cap.limit && !truthy(r.cap_decision)) ?? {};
    if (
      rev.runKey(spend.run_id) === undefined ||
      ![spend.base, spend.head, spend.implementer].every(truthy)
    )
      return cap.hold("post-cap-correction-invalid", ld.HOLD + LOST_SPEND, false);
    const result = recoverCycle({ ...cap }, spend, current);
    if (result.reason !== null) return cap.hold(result.reason, ld.HOLD + result.action, false);
    final = result.final;
  } else if (truthy(decision.cap_v1))
    return cap.hold("post-cap-correction-disabled", rev.CORRECTION_DISABLED, false);
  const pending = pendingCommand(cap, correcting);
  const reason = HOLD_REASONS.get(state);
  if (reason !== undefined || (decided && !some(final)))
    return cap.stop(reason ?? REVIEW_NEEDED, pending);
  const git = strict(rc.git);
  const observed: Observed = [rev.reviewCommit(git, rc.a.base), rev.reviewCommit(git, rc.a.head)];
  if (!some(final)) return undecided(cap, pending, observed, emit);
  return settleVerdict(cap, final, observed);
}

/**
 * The pre-lock pass, true when the cap holds. Whatever Python would raise leaves the landing to it.
 * With an `alternate` row, the review evidence also runs here: it must defer before the lock file exists.
 */
export function checkCap(rc: RC, alternate?: Defer): boolean {
  let cap: Outcome;
  try {
    cap = capLandingRecovery(rc, () => undefined);
  } catch (error) {
    if (error instanceof Defer) throw error;
    return defer("cap history");
  }
  const stopped = cap.stopped !== null;
  // Python reads that row before it reports the cap.
  if (stopped && alternate && rc.pre.prepared !== null) throw alternate;
  if (!stopped && alternate) {
    // `rc` is the silent pre-lock probe. Only the grants are shared with the locked decision.
    const { grants } = rc.pre;
    const granted = grants.has("association");
    nodeReviewEvidence(rc, cap.recovery, () => undefined);
    if (!granted) grants.delete("association");
  }
  return stopped;
}
