// A4a and A4b (#617, P2-1 option C3): `review-round --cap` and `--close-and-redesign` in TypeScript:
// `decide` (orch_review_cap.py) with its post-cap correction cycle, and the close branch of
// `_inspect_review` (orch_review_rounds.py), with the commands they print (orch_review_cap_report.py).
// The reviews lock, the ledger history, the correction policy and cycle replay, the identity router,
// the range pin, the post-cap patch hold, the redesign evidence and the append are hooks. Python's
// decide appends at most one row, under the lock, and prints only after it. The port runs every hook and renders every
// line before that row, so a decision that defers writes and prints nothing, and a report that would
// raise after the row defers before it. `_redesign` reads its rounds after the row; they are
// `review-round` rows, which a `review-cap` row never changes, so the port reads them once, before.
import { optStr, orchCommand } from "../landing/command.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { CORRECTION_DISABLED, recordedRef } from "./cap-flow.ts";
import type { CapHistory } from "./cap-flow.ts";
import { correctionEnabled, ordinaryBudget } from "./outcome.ts";
import { truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { capOutcome, pendingCorrection, reportCapDecision } from "./report-cap.ts";
import type { PendingCorrection } from "./report-cap.ts";
import { Defer } from "./report-text.ts";
import { inheritedRef } from "./review-append.ts";
import type { CapTurn } from "./review-round.ts";
import { need } from "./values.ts";

const ACTION = "action: ";
const FILES = ["assets", "catalog", "ledger"];
/** The inspection flags and `receipt_fields` that make `--cap` print its own command instead. */
const RECEIPT = [
  ..."text_only brief self_review run_id adjudicate result reviewer implementer report".split(" "),
  ..."finding_class evidence dirty resolves from_report".split(" "),
];

/** `correction.Cycle`: the replayed slot, its final verdict and whether the slot is new. */
export interface CorrectionCycle {
  readonly slot: Row;
  readonly final: Row;
  readonly changed: boolean;
  /** The ordinary review that spent the budget. */
  readonly spend: Row;
  /** The cycle's facts, which only `projectCap` reads. */
  readonly facts: unknown;
}

/** Python's calls after `recorded_ref` read its ref, the `ref` each later hook gets. */
export interface DecideHooks {
  /** `os.makedirs(...)`, then `core._reviews_lock(path)` around `work`. */
  readonly lock: <T>(work: () => T) => T;
  /** `refresh_locked_scope(core)`. */
  readonly refreshScope: () => void;
  /** `history(..., snapshots=...)`. */
  readonly history: () => CapHistory;
  /** `correction.policy(...)`: the options, or the ValueError it raises; it throws `SkillVersionHold`. */
  readonly correctionPolicy: (options: Row) => Row | string;
  /** The identity router's `observe_decision(core, "cap_decide", active_allow=...)`. */
  readonly observeDecision: (activeAllow: boolean) => void;
  /** `orch_cap_update.patch_hold(...)`: the hold, else undefined. */
  readonly patchHold: (ref: string, final: Row, base: unknown, head: unknown) => string | undefined;
  /** `updated_range_action(..., selection_only=...)`. */
  readonly updatedRangeAction: (
    ref: string,
    final: Row,
    base: unknown,
    head: unknown,
    selectionOnly: boolean,
  ) => string;
  /** `correction.replay_cycle(...)`; it throws `PyValueError` for what it refuses. */
  readonly replayCycle: (ref: string, history: CapHistory, options: Row) => CorrectionCycle;
  /** `orch_gate_projection.project_cap(facts, selection)`: the action's value. */
  readonly projectCap: (facts: unknown, selection: unknown) => string;
  /** `_range_implementer(...)`'s implementer; it throws `PyValueError` for what it refuses. */
  readonly rangeImplementer: (ref: string, spend: Row, base: string, head: string) => unknown;
  /** `orch_cap_update.pin_range(...)`: the current range, or the action it prints instead. */
  readonly pinRange: (ref: string, decision: Row) => readonly [string, string] | string;
  /** `redesign_rounds(...)`: the rounds `_redesign` prints. */
  readonly redesignRounds: (ref: string) => readonly Row[];
  /** `uuid4().hex`. */
  readonly cycleId: () => string;
  /** `core._append_ledger(path, row)`; `ready` runs right before its first byte. */
  readonly append: (row: Row, ready: () => void) => void;
}

/** `cap_command(core, a, ref, repo, root, *range_args)`. */
function capCommand(turn: CapTurn, ref: string, ...range: string[]): string {
  const { a, repo, root } = turn;
  const named = repo === "" ? [] : ["--repo-name", repo];
  const dir = root === "" ? [] : ["--repo-dir", root];
  return orchCommand(a, "review-round", ["--cap", "--ref", ref, ...named, ...dir, ...range], FILES);
}

/** `_resume_regular_review(...)`. */
function resume(turn: CapTurn, ref: string, count: number, maximum: unknown): string {
  // `ordinary_budget` read it as an integer; Python prints any size of one, JavaScript does not.
  if (!Number.isSafeInteger(maximum)) throw new Defer("max_rounds is not a safe integer");
  const args = ["--role", "reviewer", "--ref", ref, "--repo", turn.repo, "--repo-dir", turn.root];
  const select = orchCommand(turn.a, "select", args, FILES);
  return (
    `review cap has not been reached (${String(count)}/${String(maximum)}); run ${select} ` +
    '--implementer "$IMPLEMENTER" --available "$AVAILABLE_MODELS" --complexity "$TASK_COMPLEXITY" --risk "$REVIEW_RISK"'
  );
}

/** What `decide` leaves when its lock is released: the rc, its lines, its row and what raised. */
interface Planned {
  readonly rc: number;
  readonly lines: readonly string[];
  readonly row?: Row;
  readonly raised?: { readonly error: unknown };
}
const said = (rc: number, text: string): Planned => ({ rc, lines: [ACTION + text] });
/** `value is not None`. */
const present = (value: unknown): boolean => value !== undefined && value !== null;

/** The history, the options and the ref the cap records, under the lock. */
interface Seen {
  readonly history: CapHistory;
  readonly options: Row;
  readonly decision: Row;
  readonly final: Row;
  /** `recorded_ref(rounds, decision, ref)`. */
  readonly ref: string;
  readonly count: number;
  readonly capped: boolean;
}

/** `ordinary_budget`, its policy repair raised as Python's ValueError. */
function budget(rounds: readonly Row[], options: Row) {
  try {
    return ordinaryBudget(rounds, {
      max_rounds: options.max_rounds as number,
      round_counting:
        typeof options.round_counting === "string" ? options.round_counting : undefined,
    });
  } catch (error) {
    if (error instanceof TypeError || !(error instanceof Error)) throw error;
    throw new PyValueError(error.message);
  }
}

function opened(turn: CapTurn, hooks: DecideHooks): Seen {
  hooks.refreshScope();
  const history = hooks.history();
  const { rounds, decision, final } = history;
  const options = hooks.correctionPolicy(turn.options);
  if (typeof options === "string") throw new PyValueError(options);
  const { count, capped } = budget(rounds, options);
  hooks.observeDecision(truthy(decision) || capped);
  const ref = recordedRef(rounds, decision, turn.ref);
  // Python formats any other value into its commands and rows; the port does not.
  if (typeof ref !== "string") throw new Defer("the recorded ref is not a string");
  return { history, options, decision, final, ref, count, capped };
}

/** `decision.get("decision") in (None, "final-review")`. */
const finalReview = ({ decision }: Row): boolean =>
  decision === undefined || decision === null || decision === "final-review";

/** `pending_correction`'s reads, for the replayed cycle. */
function pending(
  turn: CapTurn,
  ref: string,
  cycle: CorrectionCycle,
  hooks: DecideHooks,
): PendingCorrection {
  const { a, root, repo } = turn;
  const { slot, spend, facts } = cycle;
  return {
    a,
    root,
    repo,
    ref,
    slot,
    action: (selection) => hooks.projectCap(facts, selection),
    select: (base, head) => hooks.updatedRangeAction(ref, spend, base, head, true),
    implementer: (base, head) => hooks.rangeImplementer(ref, spend, base, head),
  };
}

/**
 * C2: the post-cap correction cycle (C2a), or the v1 cap that disabled it (C2b). A cycle with its
 * final verdict goes on with its slot as the decision; one without prints its pending step, after the
 * new slot when the replay reserved one.
 */
function corrected(turn: CapTurn, seen: Seen, hooks: DecideHooks): Seen | Planned {
  const { a } = turn;
  if (truthy(a.close_and_redesign) || !finalReview(seen.decision)) return seen;
  if (!correctionEnabled(seen.options))
    return truthy(seen.decision.cap_v1) ? said(3, CORRECTION_DISABLED) : seen;
  if (!truthy(a.base) || !truthy(a.head)) {
    const range = '--base "$REVIEW_BASE" --head "$PR_HEAD" with the current PR range';
    return said(3, `run ${capCommand(turn, seen.ref)} ${range}`);
  }
  const cycle = hooks.replayCycle(seen.ref, seen.history, seen.options);
  const { slot } = cycle;
  const closeRound = seen.history.rounds.findLast((r) => r.cap_decision === "close-and-redesign");
  const final = closeRound ?? cycle.final;
  if (truthy(final)) {
    // Python marks a cycle changed only without a verdict; with one it would append and go on.
    if (cycle.changed) throw new Defer("a changed correction cycle has a final verdict");
    return { ...seen, decision: slot, final };
  }
  const lines: string[] = [];
  const raised = raising(() => {
    lines.push(ACTION + pendingCorrection(pending(turn, seen.ref, cycle, hooks)));
  });
  const row = cycle.changed ? { row: { ...slot, ts: turn.now } } : {};
  return { rc: 0, lines, ...row, ...(raised === undefined ? {} : { raised }) };
}

/** C3: a landed final review whose head moved holds the patch, else asks for the updated range. */
function landed(turn: CapTurn, seen: Seen, hooks: DecideHooks): Planned | undefined {
  const { a } = turn;
  const { final } = seen;
  const head = a.head;
  if (truthy(a.close_and_redesign) || final.cap_decision !== "land" || !truthy(head))
    return undefined;
  if (head === need(final, "head")) return undefined;
  const base = truthy(a.base) ? a.base : need(final, "base");
  const hold = hooks.patchHold(seen.ref, final, base, head);
  if (hold !== undefined && hold !== "") return said(3, hold);
  return said(3, hooks.updatedRangeAction(seen.ref, final, base, head, false));
}

/** C4: `--close-and-redesign` records the close, unless the cap closed already or asks first. */
function closing(turn: CapTurn, seen: Seen): Row | undefined {
  const { decision } = seen;
  if (!truthy(turn.a.close_and_redesign) || decision.decision === "close-and-redesign")
    return undefined;
  if (!truthy(decision) && need(seen.options, "on_cap") === "ask") return undefined;
  const inherited = truthy(decision) ? { ref_identity: inheritedRef(decision) } : {};
  const { repo, now } = turn;
  return {
    ...inherited,
    event: "review-cap",
    repo,
    ref: seen.ref,
    decision: "close-and-redesign",
    ts: now,
  };
}

type Decided = { readonly decision: Row; readonly row?: Row } | { readonly action: string };

/** C5 and C6: the range a final review pins, and the decision a first cap records. */
function pinned(turn: CapTurn, seen: Seen, hooks: DecideHooks): Decided {
  const { a, repo, now } = turn;
  const { decision, final, options } = seen;
  const pin = !truthy(decision) && need(options, "on_cap") === "final-review";
  const correct =
    decision.decision === "final-review" &&
    !truthy(decision.worker_run) &&
    !truthy(final) &&
    (truthy(a.base) || truthy(a.head));
  let current: readonly [string, string] | undefined;
  if (pin || correct) {
    const range = hooks.pinRange(seen.ref, decision);
    if (typeof range === "string") return { action: range };
    current = range;
    if (correct && (range[0] !== decision.base || range[1] !== decision.head)) {
      const moved = {
        ...decision,
        base: range[0],
        head: range[1],
        ref_identity: inheritedRef(decision),
      };
      return { decision: moved, row: moved };
    }
  }
  if (truthy(decision)) return { decision };
  const first: Row = {
    event: "review-cap",
    repo,
    ref: seen.ref,
    decision: need(options, "on_cap"),
    ts: now,
  };
  const row =
    current === undefined
      ? first
      : { ...first, base: current[0], head: current[1], cycle: hooks.cycleId() };
  return { decision: row, row };
}

/** Runs `work`, and returns what it raised unless it deferred. */
function raising(work: () => void): { readonly error: unknown } | undefined {
  try {
    work();
    return undefined;
  } catch (error) {
    if (error instanceof Defer) throw error;
    return { error };
  }
}

/** `report_cap_decision(...)`: its lines, and what it raised after them. */
function report(turn: CapTurn, seen: Seen, decision: Row, hooks: DecideHooks): Planned {
  const lines: string[] = [];
  let rounds: readonly Row[] = [];
  // `_redesign` reads the rounds for the decision's close and for a final review's. A decision without
  // one raises Python's KeyError here, before any line, as the report does; no row precedes it.
  if (capOutcome(decision, seen.final) === "close-and-redesign") {
    const failed = raising(() => {
      rounds = hooks.redesignRounds(seen.ref);
    });
    // Python printed the report's first line before `_redesign` read the rounds.
    if (failed !== undefined)
      return { rc: 0, lines: [`review cap: ${seen.ref}: close-and-redesign`], raised: failed };
  }
  const { a, root, repo } = turn;
  const { ref, final, options } = seen;
  const input = { a, root, repo, ref, decision, final, options, rounds };
  const raised = raising(() => reportCapDecision(input, (line) => void lines.push(line)));
  return raised === undefined ? { rc: 0, lines } : { rc: 0, lines, raised };
}

/** Everything `decide` decides under the reviews lock: its lines, and its row if any. */
function plan(turn: CapTurn, hooks: DecideHooks): Planned {
  const first = opened(turn, hooks);
  if (!truthy(first.decision) && !first.capped)
    return said(3, resume(turn, first.ref, first.count, need(first.options, "max_rounds")));
  const seen = corrected(turn, first, hooks);
  if ("rc" in seen) return seen;
  const held = landed(turn, seen, hooks);
  if (held !== undefined) return held;
  const close = closing(turn, seen);
  const decided = close === undefined ? pinned(turn, seen, hooks) : { decision: close, row: close };
  if ("action" in decided) return said(3, decided.action);
  const rendered = report(turn, seen, decided.decision, hooks);
  return decided.row === undefined ? rendered : { ...rendered, row: decided.row };
}

/** `plan`, then its row: written once every line has rendered, unless what follows the row raised. */
function settled(turn: CapTurn, hooks: DecideHooks): Planned {
  const planned = plan(turn, hooks);
  if (planned.row === undefined) return planned;
  if (planned.raised !== undefined) throw new Defer("the cap report raises after its row");
  hooks.append(planned.row, turn.out.commit);
  return planned;
}

/**
 * `decide(...)`: the cap decision for the ref, its one ledger row and its report. Every hook runs and
 * every line renders before the row, so a decision that defers writes and prints nothing.
 */
export function decide(turn: CapTurn, hooks: DecideHooks): number {
  const { a } = turn;
  const receipt =
    RECEIPT.some((name) => truthy(a[name])) ||
    present(a.rebase_from) ||
    present(a.merge_from) ||
    truthy(optStr(a, "forge_state"));
  if (receipt) {
    turn.out.print(ACTION + "run " + capCommand(turn, turn.ref));
    return 1;
  }
  const planned = hooks.lock(() => settled(turn, hooks));
  for (const line of planned.lines) turn.out.print(line);
  if (planned.raised !== undefined) throw planned.raised.error;
  return planned.rc;
}

/** The cap step of `review-round`: `decide` for `--cap`, else `_inspect_review`'s close. */
export function capTurn(turn: CapTurn, hooks: DecideHooks): number {
  if (truthy(turn.a.cap)) return decide(turn, hooks);
  turn.out.print(ACTION + "run " + capCommand(turn, turn.ref, "--close-and-redesign"));
  return 1;
}
