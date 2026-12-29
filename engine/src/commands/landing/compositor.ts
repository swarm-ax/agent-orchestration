// B7a P8a top-level land-check compositor (`orch_landing_check.py:60-166, 286-299`).
// Probe unsupported shapes before taking the reviews lock.
import { preference } from "../../core/assets.ts";
import type { YamlMap } from "../../core/yaml.ts";
import type { Entry } from "../review/ledger-read.ts";
import { Defer } from "../review/report-text.ts";
import * as cr from "./compositor-report.ts";
import * as ld from "./entry.ts";
import { PyOSError } from "./forge/errors.ts";
import { LANDING_RECHECK_ATTEMPTS, type RecheckPorts } from "./forge/recheck.ts";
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
type Range = ld.FinalRange | null;
type CapRes = { readonly stopped: number | null; readonly recovery: Str; readonly final: Range };
type CapPair = readonly [Str, Range];

export type CompositorGate = cr.CheckedReviewsGate & {
  lastReason: Str;
  setInputs?: (inputs: Ns | undefined) => void;
  setCheckoutRef?: (ref: string) => string;
  planAdvice?: (action: string, steps: readonly string[]) => void;
  hold: (reason: string, action?: Str, record?: boolean) => number;
};
export type CompositorPreflight = {
  readonly gate: CompositorGate;
  readonly replay: ld.LandArgs;
  readonly clearing: boolean;
  readonly item: ld.ForgeItem | null;
  readonly prepared: Prep | null;
  readonly li?: ld.LandingInputs;
  readonly repoDir?: string;
};
export type CompositorPolicy = {
  readonly assets: YamlMap;
  readonly repo: Str;
  readonly ledgerPath: string;
  readonly fixedRepo?: boolean;
  readonly router?: ld.IdentityRouter;
};
export type SnapshotHandle = Record<"invalidate" | "ensureLoaded", () => void> & {
  readonly refreshIfChanged: () => boolean;
};
export type EvidenceWithCapResult<E = unknown> = readonly [E | number, Str, Range];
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
  readonly landingInputs: (a: Ns, emit?: Emit) => Pre | number;
  readonly landingPolicy: (a: Ns, pre: Pre, emit?: Emit) => Pol | number;
  readonly planPolicy?: (pol: Pol) => ld.LandingPolicy;
  readonly precheck?: (ctx: Ctx) => void;
  readonly reportGithubCi?: (
    replay: ld.LandArgs,
    prep: Prep,
    dl: number | undefined,
    emit?: Emit,
  ) => void;
  readonly prepareReviewsLockDir?: (path: string) => void;
  readonly refreshLockedScope: () => boolean;
  readonly admissionHold: (repo: Str, path: string) => Str;
  readonly readReviewEntries: (path: string) => Entries;
  readonly settle?: (ctx: Ctx, decide: () => number) => number;
  readonly protocolReminder: (a: ld.LandArgs, pol: Pol, entries: Entries) => cr.AdvisoryProducer;
  readonly linkedRecovery?: (
    ctx: Ctx,
    entries: Entries,
    emit?: Emit,
  ) => EvidenceWithCapResult<E> | null;
  readonly capLandingRecovery: (ctx: Ctx, entries: Entries, emit: Emit) => CapRes;
  readonly reviewEvidence: (ctx: Ctx, capR: Str, emit: Emit) => E | number;
  readonly reviewApproval: (ctx: Ctx, ev: E, capR: Str, emit: Emit) => A | number;
  readonly confirmObservedStatus: (ctx: Ctx, app: A, emit: Emit) => number;
  readonly approvedLanding: (ctx: Ctx, ev: E, app: A, cap: CapPair, emit: Emit) => number;
};

type Ports<E, A> = CompositorPorts<E, A>;
type Stop = ld.LandingStop;
const noteHold = (a: Ns, r: Str, rc: number): number => ((a["_last_hold_reason"] = r), rc);
const heldStop = (rc: number, lastReason: Str): Stop => ({
  rc,
  action: null,
  recorded: null,
  lastReason,
});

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
    pre.item !== null && ld.oneCall(a) ? (p.linkedRecovery?.(ctx, entries, emit) ?? null) : null;
  if (linked !== null) return linked;
  const cap = p.capLandingRecovery(ctx, entries, emit);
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

function admissionHold<E, A>(pol: Pol, p: Ports<E, A>): Str {
  return pol.fixedRepo === false && pol.router
    ? pol.router.admissionHold(null)
    : p.admissionHold(pol.repo, pol.ledgerPath);
}

/** `orch_landing_check._revalidate_ledger_decision` (Architect #52 point 3). */
export function revalidateLedgerDecision<E, A>(
  ctx: Ctx,
  p: Ports<E, A>,
  emit: Emit = p.out,
): ld.LandingStop | null {
  const [a, pre, pol] = ctx;
  const msg = admissionHold(pol, p);
  if (msg !== null && msg !== "") {
    emit(`action: ${msg}`);
    return heldStop(noteHold(a, "review-identity", 3), "review-identity");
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
  buf.forEach(emit);
  return heldStop(noteHold(a, pre.gate.lastReason, rc), pre.gate.lastReason);
}

function precheckDefer<E, A>(ctx: Ctx, p: Ports<E, A>): void {
  const [a, pre, pol] = ctx;
  const gate: CompositorGate = Object.assign({}, pre.gate, {
    deferReminder: () => undefined,
    hold: () => 3,
    setInputs: () => undefined,
  });
  const probe: Ctx = [{ ...a }, Object.assign({}, pre, { gate }), pol];
  p.precheck?.(probe);
  try {
    const entries = p.readReviewEntries(pol.ledgerPath);
    const quiet = () => undefined;
    if (pre.item !== null && ld.oneCall(a)) p.linkedRecovery?.(probe, entries, quiet);
    const cap = p.capLandingRecovery(probe, entries, quiet);
    if (ld.optStr(a, "plan_ref") !== undefined && cap.stopped === null) {
      const ev = p.reviewEvidence(probe, cap.recovery, quiet);
      if (typeof ev !== "number") p.reviewApproval(probe, ev, cap.recovery, quiet);
    }
  } catch (err) {
    if (err instanceof Defer) throw err;
  }
}

function lockSnap<E, A>(
  ctx: Ctx,
  snap: SnapshotHandle,
  p: Ports<E, A>,
  dl?: number,
): number | null {
  const [a, pre, pol] = ctx;
  const holdErr = (r: string, m: string) => noteHold(a, r, pre.gate.hold(r, ld.HOLD + m));
  try {
    p.prepareReviewsLockDir?.(pol.ledgerPath);
    snap.ensureLoaded();
    const { advanceIfUnaffected, reloadUnlocked } = p.recheck;
    for (let attempt = 0; attempt < LANDING_RECHECK_ATTEMPTS; attempt++) {
      const stable = p.recheck.lock(dl, () => {
        if (p.refreshLockedScope()) return false;
        const current = p.recheck.revision();
        if (advanceIfUnaffected ? !advanceIfUnaffected(current) : snap.refreshIfChanged())
          return false;
        a["_landing_evidence_revision"] = current;
        return true;
      });
      if (stable) return null;
      if (reloadUnlocked) reloadUnlocked();
      else snap.invalidate();
      const msg = admissionHold(pol, p);
      if (msg !== null && msg !== "")
        return (p.out(`action: ${msg}`), noteHold(a, "review-identity", 3));
      if (!reloadUnlocked) {
        snap.ensureLoaded();
        a["_landing_evidence_revision"] = p.recheck.revision();
        return null;
      }
    }
    return holdErr(
      "review-ledger",
      "review ledger changed continuously during verification; rerun land-check",
    );
  } catch (err) {
    if (err instanceof PyTimeoutError || err instanceof ld.LandingTimeout)
      return holdErr("checks-pending", "wait-checks budget expired");
    if (err instanceof PyOSError)
      return holdErr("review-ledger", "restore access to the review ledger");
    throw err;
  }
}

/** `orch_landing_check._check_landing`: works on a shallow copy so `Defer` leaves `a` unmutated. */
export function checkLanding<E, A>(a: Ns, p: Ports<E, A>): number {
  const work: Ns = { ...a };
  const [path, wait, rawDl] = [
    p.defaultLedgerPath(work),
    work["wait_checks"] === true,
    work["_wait_checks_deadline"] ?? null,
  ];
  if (rawDl !== null && (typeof rawDl !== "number" || !Number.isFinite(rawDl))) {
    p.out("action: hold landing; rerun land-check with a fresh wait-checks budget");
    return noteHold(a, "checks-pending", 3);
  }
  if (wait && ld.oneCall(work) && rawDl === null)
    work["_wait_checks_deadline"] = p.monotonic() + waitChecksConfig(p.env)[2];
  const wdl = work["_wait_checks_deadline"];
  const dl = typeof wdl === "number" ? wdl : undefined;
  const run = (): number =>
    p.withSnapshot(path, (snap) => {
      const pre = p.landingInputs(work, p.out);
      if (typeof pre === "number") return cr.projectLanding(pre).exitCode;
      const pol = p.landingPolicy(work, pre, p.out);
      if (typeof pol === "number")
        return noteHold(work, pre.gate.lastReason, cr.projectLanding(pol).exitCode);
      const ctx: Ctx = [work, pre, pol];
      cr.withRefShadow(() => precheckDefer(ctx, p));
      const gh =
        pre.prepared !== null && work["adapter"] === "github" && !ld.given(work, "forge_state");
      if (gh && preference(pol.assets, "landing.github_check_evidence") === true)
        p.reportGithubCi?.(pre.replay, pre.prepared, dl, p.out);
      const decide = (): number => {
        if (!pre.clearing) {
          const hold = lockSnap(ctx, snap, p, dl);
          if (hold !== null) return hold;
        }
        const rc = cr.checkedReviews(pre.gate, p.out, (emit) => {
          if (!pre.clearing)
            work["_revalidate_ledger_decision"] = () => revalidateLedgerDecision(ctx, p, emit);
          return decideReviews(ctx, p, emit);
        });
        return noteHold(work, pre.gate.lastReason, rc);
      };
      return p.settle ? p.settle(ctx, decide) : decide();
    });
  try {
    const rc = cr.withRefShadow(() =>
      p.withGitDeadline !== undefined ? p.withGitDeadline(dl, run) : run(),
    );
    return (Object.assign(a, work), rc);
  } catch (err) {
    if (!(err instanceof Defer)) Object.assign(a, work);
    throw err;
  }
}

/** `orch_landing_check.land_check_cmd`: top-level `land-check` dispatch. */
export function landCheckCmd<E, A>(a: Ns, p: Ports<E, A>, discover?: (a: Ns) => number): number {
  // Lock reloads and one-call passes read the same archives again.
  return ld.withArchiveMemo(() => dispatchLandCheck(a, p, discover));
}

function dispatchLandCheck<E, A>(a: Ns, p: Ports<E, A>, discover?: (a: Ns) => number): number {
  const qc = ld.queueConfirmationStop(a);
  if (qc !== undefined) {
    if (qc.action !== null) p.out(`action: ${qc.action}`);
    return qc.rc;
  }
  if (a["status"] === true) return p.queueStatus(a);
  if (a["plan"] === true) {
    if (!discover) throw new Defer("land-check --plan needs a discovery reader");
    return discover(a);
  }
  if (ld.oneCall(a))
    return cr.landOneCall(a, p, (ns, emit) => checkLanding(ns, { ...p, out: emit }));
  return checkLanding(a, p);
}
