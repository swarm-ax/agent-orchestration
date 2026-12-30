// Read-only `land-check --plan` review-chain planner (`orch_review_plan.py`).
import type { Git } from "../review/entry.ts";
import type { Entry } from "../review/ledger-read.ts";
import { Defer } from "../review/report-text.ts";
import { given, landCheckCommand, optStr, type LandArgs } from "./command.ts";
import { formatReminders, projectLanding } from "./compositor-report.ts";
import type { CompositorPolicy, CompositorPreflight, CompositorPorts } from "./compositor.ts";
import type { LandingInputs, LandingPolicy } from "./entry.ts";
import { parseForgeItem } from "./forge-item.ts";
import * as po from "./plan-output.ts";
import { ledgerRefKey } from "./review-authors.ts";

type Emit = (line: string) => void;
type Reminder = Parameters<typeof formatReminders>[1][number] | null | undefined;

function stop(emit: Emit, message: string | undefined, rc = 3): number {
  if (message !== undefined && message !== "") emit(`action: ${message}`);
  return rc;
}

function captureGate(emit: Emit) {
  let action: string | undefined;
  const sink: Emit = (line) => {
    if (line.startsWith("action: ")) action = line.slice(8);
    else emit(line);
  };
  return { sink, getAction: () => action };
}

type Range = {
  readonly ready: readonly unknown[] | null;
  readonly approved: boolean;
  readonly steps: readonly string[];
  readonly update: readonly string[] | null;
  readonly entries: readonly Entry[];
};
type Scope = {
  readonly a: LandArgs;
  readonly replay: LandArgs;
  readonly pre: CompositorPreflight;
  readonly pol: CompositorPolicy;
  readonly li: LandingInputs;
  readonly root: string;
  readonly lp: LandingPolicy;
  readonly git: Git;
  readonly target: readonly [string, string];
  readonly gate: ReturnType<typeof captureGate>;
};

function advise(emit: Emit, reminder: Reminder): void {
  const list = reminder ? [reminder] : [];
  formatReminders(projectLanding(0), list, "advisory: ").forEach(emit);
}

function renderPlanOutcome(s: Scope, r: Range, emit: Emit): number {
  const { a, replay, pre, li, root, lp, git, target } = s;
  const retry = po.verifyCommand(replay, root, li.receiptMode);
  const action = po.planAction(r.steps, r.ready, r.approved);
  advise(emit, pre.gate.protocolReminder);
  if (action === "verify") return stop(emit, `run ${retry} to verify landing`, 0);
  if (action === "recover") return stop(emit, s.gate.getAction() ?? `run ${retry}`, 0);
  const follow = (commands: readonly string[]) => {
    po.renderSteps(commands, emit);
    return stop(emit, "follow the numbered review plan", 0);
  };
  if (r.update !== null) return follow(r.update);
  const alternate = po.alternateRef(a, pre.item, lp, target, r.entries, git);
  if (alternate !== null) {
    const msg = `matching range recorded under ${alternate}; keep the review and landing ref consistent`;
    advise(emit, () => msg);
  }
  if (!li.receiptMode) {
    const item = parseForgeItem(optStr(a, "ref") ?? "") ?? parseForgeItem(alternate ?? "");
    if (item && po.checkoutHasForgeRepo(git, item.repo))
      return stop(emit, `run ${po.canonicalPreflight(replay, root, item)}`, 0);
  }
  const { repo, ref } = lp;
  const commands =
    r.steps.length > 0 ? r.steps : [po.planReviewFix(a, root, repo, ref, target[0], target[1])];
  return follow([...commands, po.verifyCommand(replay, root, li.receiptMode, commands)]);
}

/** `orch_review_plan._plan_range`: the review state of the committed range, or an exit code. */
function planRange<E extends { ready: readonly unknown[] }, A>(
  s: Scope,
  p: CompositorPorts<E, A>,
): Range | number {
  const { a, replay, pre, pol, li, root, lp, git, target } = s;
  const stale = () =>
    po.staleUpdate(replay, root, target, li.targetTip, lp.queue, li.receiptMode, git);
  const none = { ready: null, approved: false, steps: [], entries: [] };
  if (git(["merge-base", "--is-ancestor", target[0], target[1]]).code !== 0) {
    const update = target[0] === li.targetTip ? stale() : null;
    if (update !== null) return { ...none, update, steps: update };
    return stop(
      p.out,
      "pass --base with the merge base of the target tip and the proposed --head, then rerun land-check --plan",
      1,
    );
  }
  const ctx = [a, pre, pol] as const;
  const entries = p.readReviewEntries(pol.ledgerPath);
  let steps: readonly string[] = [];
  pre.gate.protocolReminder = p.protocolReminder(a, pol, entries);
  pre.gate.planAdvice = (_action, next) => {
    // A scope step makes Python replan after it; that route is not ported.
    if (next.some((step) => step.includes(" scope "))) throw new Defer("land-check --plan replan");
    steps = next;
  };
  const cap = p.capLandingRecovery(ctx, entries, s.gate.sink);
  const ev = cap.stopped ?? p.reviewEvidence(ctx, cap.recovery, s.gate.sink);
  const ready = typeof ev === "number" ? null : ev.ready;
  const capped = cap.recovery !== null || cap.final !== null;
  const update = !capped && (ready !== null || steps.length > 0) ? stale() : null;
  let approved = false;
  if (typeof ev !== "number" && ev.ready.length > 0 && update === null && steps.length === 0)
    approved = typeof p.reviewApproval(ctx, ev, cap.recovery, s.gate.sink) !== "number";
  return { ready, approved, steps: update ?? steps, update, entries };
}

/** A dirty checkout cannot be planned: review it from a clean one. */
function dirtyStop<E extends { ready: readonly unknown[] }, A>(
  s: Scope,
  p: CompositorPorts<E, A>,
): number {
  const entries = p.readReviewEntries(s.pol.ledgerPath);
  const key = s.pre.item === null ? ledgerRefKey : (ref: unknown) => ref;
  if (po.hasPendingCandidate(entries, s.lp, key))
    throw new Defer("land-check --plan candidate recovery");
  const resume = landCheckCommand(s.replay, ["--plan", "--repo", s.root], ["repo"]);
  const range = `${s.target[0]}..${s.target[1]}`;
  return stop(p.out, `review ${range} from a clean checkout, then run ${resume}`, 0);
}

function planTarget(
  a: LandArgs,
  pre: CompositorPreflight,
  git: Git,
): readonly [string, string] | null {
  if (!pre.prepared) return po.checkoutRange(a, git);
  const [base, head] = [optStr(a, "base"), pre.prepared.state["head"]];
  return base !== undefined && typeof head === "string" ? [base, head] : null;
}

/** `orch_review_plan.land_plan_cmd`: strictly read-only, zero locks and zero writes. */
export function planDiscovery<E extends { ready: readonly unknown[] }, A>(
  raw: LandArgs,
  p: CompositorPorts<E, A>,
  gitAt: (repo: string) => Git,
): number {
  const a = { ...raw };
  const emit = p.out;
  if (["operation", "receipt", "clear_followup", "entry"].some((key) => given(a, key)))
    return stop(emit, "rerun land-check --plan with preflight arguments", 1);
  return p.withSnapshot(p.defaultLedgerPath(a), () => {
    const gate = captureGate(emit);
    const preRaw = p.landingInputs(a, gate.sink);
    if (typeof preRaw === "number") return stop(emit, gate.getAction(), 1);
    const polRaw = p.landingPolicy(a, preRaw, gate.sink);
    if (typeof polRaw === "number") return polRaw === 0 ? 0 : stop(emit, gate.getAction(), 1);
    const { li, repoDir: root } = preRaw;
    const lp = p.planPolicy?.(polRaw);
    if (!li || root === undefined || !lp) throw new Defer("land-check --plan ports");
    const git = gitAt(root);
    p.precheck?.([a, preRaw, polRaw]);
    // Python holds an inferred project name on a required review; that route is not ported.
    if (lp.required && !lp.fixedRepo && po.hasRepoRows(p.readReviewEntries(polRaw.ledgerPath), lp))
      throw new Defer("land-check --plan unverified identity");
    const target = planTarget(a, preRaw, git);
    if (target === null)
      return stop(
        emit,
        "pass --base and --head for a committed range with an ancestral base, or use a fetched target",
        1,
      );
    const replay = { ...raw };
    const scope: Scope = { a, replay, pre: preRaw, pol: polRaw, li, root, lp, git, target, gate };
    const status = git([
      "status",
      "--porcelain=v1",
      "--untracked-files=no",
      "--ignore-submodules=none",
    ]);
    if (status.code !== 0 || status.text.trim() !== "") return dirtyStop(scope, p);
    const range = planRange(scope, p);
    return typeof range === "number" ? range : renderPlanOutcome(scope, range, emit);
  });
}
