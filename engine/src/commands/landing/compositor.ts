// B7a P8a top-level land-check compositor (`orch_landing_check.py:60-166, 286-299`).
// Every Defer (--plan or unsupported shape) runs before any write, lockfile, output, or mutation.
import { preference } from "../../core/assets.ts";
import type { YamlMap } from "../../core/yaml.ts";
import type { Entry } from "../review/ledger-read.ts";
import { Defer } from "../review/report-text.ts";
import * as cr from "./compositor-report.ts";
import * as ld from "./entry.ts";
import { PyOSError } from "./forge/errors.ts";
import type { RecheckPorts } from "./forge/recheck.ts";
import { PyTimeoutError } from "./forge/state-files.ts";
import { waitChecksConfig } from "./forge/wait-checks.ts";

type Ns = Record<string, unknown>;
type Str = string | null;
type Emit = (line: string) => void;
type Prep = ld.Prepared & { readonly saved?: ld.JsonObject | null };
type Pre = CompositorPreflight;
type Pol = CompositorPolicy;
type Ctx = readonly [Ns, Pre, Pol];
type Entries = readonly Entry[];
type CapRes = {
  readonly stopped: number | null;
  readonly recovery: Str;
  readonly final: ld.FinalRange | null;
};
type CapPair = readonly [Str, ld.FinalRange | null];

export type CompositorGate = cr.CheckedReviewsGate & {
  lastReason: Str;
  hold: (reason: string, action?: Str, record?: boolean) => number;
};
export type CompositorPreflight = {
  readonly gate: CompositorGate;
  readonly replay: ld.LandArgs;
  readonly clearing: boolean;
  readonly item: ld.ForgeItem | null;
  readonly prepared: Prep | null;
};
export type CompositorPolicy = {
  readonly assets: YamlMap;
  readonly repo: Str;
  readonly ledgerPath: string;
};
export type SnapshotHandle = {
  readonly refreshIfChanged: () => boolean;
  readonly invalidate: () => void;
  readonly ensureLoaded: () => void;
};
export type EvidenceWithCapResult<E = unknown> = readonly [E | number, Str, ld.FinalRange | null];
export type CompositorPorts<E = unknown, A = unknown> = {
  readonly out: Emit;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly monotonic: () => number;
  readonly defaultLedgerPath: (a: ld.LandArgs) => string;
  readonly queueStatus: (a: ld.LandArgs) => number;
  readonly reviewFix: (a: ld.LandArgs, head: string) => string;
  readonly recheck: RecheckPorts;
  readonly withGitDeadline?: <T>(dl: number | undefined, work: () => T) => T;
  readonly withSnapshot: <T>(path: string, work: (snap: SnapshotHandle) => T) => T;
  readonly landingInputs: (a: Ns) => Pre | number;
  readonly landingPolicy: (a: Ns, pre: Pre) => Pol | number;
  readonly reportGithubCi?: (replay: ld.LandArgs, prep: Prep, dl: number | undefined) => void;
  readonly prepareReviewsLockDir?: (path: string) => void;
  readonly refreshLockedScope: () => boolean;
  readonly admissionHold: (repo: Str, path: string) => Str;
  readonly readReviewEntries: (path: string) => Entries;
  readonly protocolReminder: (a: ld.LandArgs, pol: Pol, entries: Entries) => cr.AdvisoryProducer;
  readonly linkedRecovery?: (ctx: Ctx, entries: Entries) => EvidenceWithCapResult<E> | null;
  readonly capLandingRecovery: (ctx: Ctx, entries: Entries) => CapRes;
  readonly reviewEvidence: (ctx: Ctx, capR: Str, emit: Emit) => E | number;
  readonly reviewApproval: (ctx: Ctx, ev: E, capR: Str, emit: Emit) => A | number;
  readonly confirmObservedStatus: (ctx: Ctx, app: A, emit: Emit) => number;
  readonly approvedLanding: (ctx: Ctx, ev: E, app: A, cap: CapPair, emit: Emit) => number;
};

type Ports<E, A> = CompositorPorts<E, A>;
const noteHold = (a: Ns, r: Str, rc: number): number => ((a["_last_hold_reason"] = r), rc);

/** `orch_landing_check._review_evidence_with_cap`. */
export function reviewEvidenceWithCap<E, A>(
  ctx: Ctx,
  p: Ports<E, A>,
  emit: Emit,
): EvidenceWithCapResult<E> {
  const [a, pre, pol] = ctx;
  const entries = p.readReviewEntries(pol.ledgerPath);
  pre.gate.protocolReminder = p.protocolReminder(a, pol, entries);
  const linked =
    pre.item !== null && ld.oneCall(a) ? (p.linkedRecovery?.(ctx, entries) ?? null) : null;
  if (linked !== null) return linked;
  const cap = p.capLandingRecovery(ctx, entries);
  return [cap.stopped ?? p.reviewEvidence(ctx, cap.recovery, emit), cap.recovery, cap.final];
}

/** `orch_landing_check._decide_reviews`. */
export function decideReviews<E, A>(ctx: Ctx, p: Ports<E, A>, emit: Emit): number {
  const [ev, capR, capF] = reviewEvidenceWithCap(ctx, p, emit);
  if (typeof ev === "number") return ev;
  const app = p.reviewApproval(ctx, ev, capR, emit);
  if (typeof app === "number") return app;
  if (ld.given(ctx[0], "_observed_landing")) return p.confirmObservedStatus(ctx, app, emit);
  return p.approvedLanding(ctx, ev, app, [capR, capF], emit);
}

/** `orch_landing_check._revalidate_ledger_decision` (Architect #52 point 3). */
export function revalidateLedgerDecision<E, A>(ctx: Ctx, p: Ports<E, A>): ld.LandingStop | null {
  const [a, pre, pol] = ctx;
  const msg = p.admissionHold(pol.repo, pol.ledgerPath);
  if (msg !== null && msg !== "") {
    noteHold(a, "review-identity", 3);
    p.out(`action: ${msg}`);
    return { rc: 3, action: null, recorded: null, lastReason: "review-identity" };
  }
  const buf: string[] = [];
  a["_revalidate_only"] = true;
  let rc: number;
  try {
    rc = decideReviews(ctx, p, (l) => void buf.push(l));
  } finally {
    a["_revalidate_only"] = false;
  }
  if (rc === 0) return null;
  buf.forEach(p.out);
  noteHold(a, pre.gate.lastReason, rc);
  return { rc, action: null, recorded: null, lastReason: pre.gate.lastReason };
}

function lockSnapshot<E, A>(
  ctx: Ctx,
  snap: SnapshotHandle,
  p: Ports<E, A>,
  dl?: number,
): number | null {
  const [a, pre, pol] = ctx;
  try {
    p.prepareReviewsLockDir?.(pol.ledgerPath);
    return p.recheck.lock(dl, () => {
      if (p.refreshLockedScope() || snap.refreshIfChanged()) {
        snap.invalidate();
        const msg = p.admissionHold(pol.repo, pol.ledgerPath);
        if (msg !== null && msg !== "")
          return (p.out(`action: ${msg}`), noteHold(a, "review-identity", 3));
      }
      snap.ensureLoaded();
      a["_landing_evidence_revision"] = p.recheck.revision();
      return null;
    });
  } catch (err) {
    if (err instanceof PyTimeoutError || err instanceof ld.LandingTimeout)
      return noteHold(
        a,
        "checks-pending",
        pre.gate.hold("checks-pending", "hold landing; wait-checks budget expired"),
      );
    if (err instanceof PyOSError)
      return noteHold(
        a,
        "review-ledger",
        pre.gate.hold("review-ledger", "hold landing; restore access to the review ledger"),
      );
    throw err;
  }
}

/** `orch_landing_check._check_landing`. */
export function checkLanding<E, A>(a: Ns, p: Ports<E, A>): number {
  const path = p.defaultLedgerPath(a);
  if (a["wait_checks"] === true && ld.oneCall(a) && (a["_wait_checks_deadline"] ?? null) === null)
    a["_wait_checks_deadline"] = p.monotonic() + waitChecksConfig(p.env)[2];
  const dl =
    typeof a["_wait_checks_deadline"] === "number" ? a["_wait_checks_deadline"] : undefined;
  const run = (): number =>
    p.withSnapshot(path, (snap) => {
      const pre = p.landingInputs(a);
      if (typeof pre === "number") return cr.projectLanding(pre).exitCode;
      const pol = p.landingPolicy(a, pre);
      if (typeof pol === "number")
        return noteHold(a, pre.gate.lastReason, cr.projectLanding(pol).exitCode);
      const ghCi =
        pre.prepared !== null && a["adapter"] === "github" && !ld.given(a, "forge_state");
      if (ghCi && preference(pol.assets, "landing.github_check_evidence") === true)
        p.reportGithubCi?.(pre.replay, pre.prepared, dl);
      const ctx: Ctx = [a, pre, pol];
      if (!pre.clearing) {
        const hold = lockSnapshot(ctx, snap, p, dl);
        if (hold !== null) return hold;
        a["_revalidate_ledger_decision"] = () => revalidateLedgerDecision(ctx, p);
      }
      const rc = cr.checkedReviews(pre.gate, p.out, (emit) => decideReviews(ctx, p, emit));
      return noteHold(a, pre.gate.lastReason, rc);
    });
  return p.withGitDeadline !== undefined ? p.withGitDeadline(dl, run) : run();
}

/** `orch_landing_check.land_check_cmd`: top-level `land-check` dispatch (`--plan` defers silently). */
export function landCheckCmd<E, A>(a: Ns, p: Ports<E, A>): number {
  const qc = ld.queueConfirmationStop(a);
  if (qc !== undefined) return (qc.action !== null && p.out(`action: ${qc.action}`), qc.rc);
  if (a["status"] === true) return p.queueStatus(a);
  if (a["plan"] === true) throw new Defer("land-check --plan is not ported");
  if (ld.oneCall(a))
    return cr.landOneCall(a, { out: p.out, reviewFix: p.reviewFix }, (ns, emit) =>
      checkLanding(ns, { ...p, out: emit }),
    );
  return checkLanding(a, p);
}
