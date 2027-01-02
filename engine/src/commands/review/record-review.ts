import { capStep, type CapHistory, type CapHooks, type Coordinates } from "./cap-flow.ts";
import { withFindingPaths } from "./finding-paths.ts";
import { put, truthy, type Row } from "./projection.ts";
import { withReviewSnapshot, type PrepareReview, type ReviewsLock } from "./record-snapshot.ts";
import {
  deferBeforeLock,
  reviewCheckoutNames,
  reviewView,
  type View,
  type ViewPorts,
} from "./record-view.ts";
import { reportInputs, type ReportInputs } from "./report-inputs.ts";
import { Defer, deferralReason } from "./report-text.ts";
import { appendedReview, type ReviewWrite } from "./review-append.ts";
import { reviewTurn, type Turn, type TurnHooks } from "./turn.ts";
import { pyEquals } from "./values.ts";

export interface RecordInput {
  readonly path: string;
  /** The incoming row: `event`, `run_id`, `repo`, `ref` and the recorded evidence. */
  readonly record: Row;
  /** `now.isoformat(timespec="seconds")`. */
  readonly now: string;
  readonly selfLimit: number;
  readonly aliases: ReadonlyMap<string, string>;
  readonly rebaseFrom?: string | undefined;
  readonly mergeFrom?: string | undefined;
  readonly options: Row;
  /** `--adjudicate` was given. */
  readonly adjudicate: boolean;
  /** `--base` and `--head`, which the command always sets. */
  readonly coordinates: Coordinates;
  /** The reviewed checkout; without it no finding paths are recorded. */
  readonly repoDir?: string | undefined;
  /** Runs on the row the turn would record, before anything is written: a caller that cannot finish
   *  what follows the write defers here (b4i-r1 F1). */
  readonly writing?: (row: Row) => void;
  /** Runs inside the store's write after every check that defers, right before the first byte, so
   *  the round's held lines reach the writer before the ledger changes and never before a deferral. */
  readonly beforeWrite?: () => void;
  /** `a._review_target`, when the round read one. */
  readonly target?: import("./round-inputs.ts").RoundTarget | undefined;
}

/** `_record_review_ci`: the failed checks, the fix commands and the fields it sets (`red_ci`). */
export interface CiRead {
  readonly failed: readonly string[];
  readonly fixes: readonly string[];
  readonly fields?: Row;
}

/** The turn as the evidence check sees it, before the cap step's fields. */
export type TakenTurn = Extract<Turn, { kind: "turn" }>;

export interface TailHooks {
  /** `prepare_adjudications(...)` on the snapshot: the outcomes, or why `--adjudicate` refuses. */
  readonly adjudications: (effective: Row, turn: TakenTurn, seen: CapHistory) => unknown[] | string;
  /** Reconcile adjudicated verdict and build `ReviewFindingAdjudicated` events to emit. */
  readonly prepareEmitAdjudications?: (
    effective: Row,
    outcomes: readonly Row[],
    previous: Row,
    now: string,
  ) => { readonly effective: Row; readonly events: readonly Row[] };
  /** `validate_review_evidence(effective, n, rows, record.get("resolves", []), ...)`: why it holds. */
  readonly evidence: (effective: Row, turn: TakenTurn, view: ReviewView) => string | undefined;
  /** `attach_manifest(repo_dir, effective)` on a dirty first round: the fields it sets. */
  readonly manifest: (effective: Row) => Row;
  /** `_record_review_ci(args, effective, emit)`, or why it refuses. */
  readonly ci: (effective: Row, emit: (line: string) => void) => CiRead | string;
}

export interface RecordPorts extends ViewPorts {
  /** The reviews lock: `nodeLocks` over the file Python's `reviews_lock` takes, unless injected. */
  readonly locks?: ReviewsLock & { readonly lockWaitMs?: number; readonly limitMs?: number };
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly preflight?: PrepareReview;
  readonly accepted?: () => void;
  /** `os.path.realpath(path)`. */
  readonly realpath: (path: string) => string;
  /** `os.makedirs(folder, exist_ok=True)`. */
  readonly makedirs: (folder: string) => void;
  /** `refresh_locked_scope` and the snapshot refresh: a projection that changed while waiting. */
  readonly refresh: () => void;
  readonly turn: TurnHooks;
  readonly cap: CapHooks;
  readonly tail: TailHooks;
  /** `redesign_rounds(core, path, assets, repo, ref)`. */
  readonly redesignRounds: () => readonly Row[];
  /** `_refs.decorate(entry)`: the row with the ref identity and shadow fields of the change. */
  readonly decorate: (row: Row) => Row;
  /** `validate_effect`: why the identity admission holds the write, else undefined. */
  readonly admit: () => string | undefined;
  /** The store's append inside the reviews lock: it runs `admit` under the ledger's writers' lock, as
   *  `commit` does, and returns its hold with nothing written; `ready` runs right before the first
   *  byte, once nothing can defer. Its `check` runs before any lock. */
  readonly write: ReviewWrite;
}

/** `(ci_lines, failed_checks, ci_fixes)`. */
export interface RecordedCi {
  readonly lines: readonly string[];
  readonly failed: readonly string[];
  readonly fixes: readonly string[];
}

export type RecordedTurn =
  | { readonly kind: "invalid"; readonly message: string }
  | {
      readonly kind: "recorded";
      readonly n: number;
      /** The recorded row, with the fields `_append_review` set when it was written. */
      readonly row: Row;
      /** The incoming row as `_record_review` leaves it: the gate fingerprints it as `review`. */
      readonly record: Row;
      readonly ci: RecordedCi;
      readonly report: ReportInputs;
      readonly written: boolean;
      /** The run ID was already among the ref's rows: a replay or an amend, never a new review. */
      readonly repeated: boolean;
      readonly fixRound: boolean;
      /** The ref's rounds before this turn, in ledger order. */
      readonly earlier: readonly Row[];
    };

/** The ledger view of a turn that reached its rows. */
export type ReviewView = Extract<View, { kind: "view" }>;

const NO_CI: RecordedCi = { lines: [], failed: [], fixes: [] };
const NO_REPORT: ReportInputs = { snapshot: undefined, total: 0, rung: undefined };
const invalid = (message: string): RecordedTurn => ({ kind: "invalid", message });
const recorded = (n: number, row: Row, record: Row, written: boolean): RecordedTurn => {
  const [report, ci, earlier] = [NO_REPORT, NO_CI, []];
  const flags = { written, repeated: !written, fixRound: false, earlier };
  return { kind: "recorded", n, row, record, ci, report, ...flags };
};

type Prepared = () => RecordedTurn;
const unchanged =
  (turn: RecordedTurn): Prepared =>
  () =>
    turn;

type Appending = Pick<TakenTurn, "effective" | "previous" | "added">;

/** `_append_review` and `_append_ledger`: the returned row, or why the admission holds the write. */
function append(
  input: RecordInput,
  ports: RecordPorts,
  turn: Appending,
  adjudications: readonly Row[] = [],
) {
  const { effective, row } = appendedReview(turn.effective, turn.previous, turn.added, input.now);
  input.writing?.(effective);
  const decorated = ports.decorate(row);
  const preceding =
    adjudications.length > 0 ? adjudications.map((event) => ports.decorate(event)) : undefined;
  return () =>
    ports.write(decorated, ports.admit, input.beforeWrite, undefined, preceding) ?? effective;
}

/** A first self-review below the limit: the row as given with the checkout head. */
function selfReview(input: RecordInput, view: ReviewView, ports: RecordPorts): Prepared {
  const { record } = input;
  if (record.event !== "self-review") throw new Defer("an event other than a review turn");
  const { rows, n } = view;
  if (n <= rows.length || rows.length >= input.selfLimit)
    return unchanged(recorded(rows.length, record, record, false));
  if (truthy(record._candidate)) throw new Defer("a staged self-review");
  if (input.rebaseFrom !== undefined || input.mergeFrom !== undefined)
    throw new Defer("a self-review of a range diff");
  const effective = Object.fromEntries(
    Object.entries(record).filter(([key]) => key !== "_candidate"),
  );
  const head = ports.turn.checkoutHead();
  if (truthy(head)) put(effective, "checkout_head", head);
  const write = append(input, ports, { effective, previous: {}, added: [] });
  return () => {
    const row = write();
    return typeof row === "string" ? invalid(row) : recorded(n, row, effective, true);
  };
}

/** After the cap step: adjudications, evidence, the r1 manifest, CI, `--resolves` and unclassified findings. */
function tail(
  view: ReviewView,
  turn: TakenTurn,
  capped: Row,
  seen: CapHistory,
  hooks: TailHooks,
  now: string,
) {
  const { previous, record } = turn;
  let effective = capped;
  let adjudicationEvents: readonly Row[] = [];
  const outcomes = hooks.adjudications(effective, turn, seen);
  if (typeof outcomes === "string") return outcomes;
  if (outcomes.length > 0) {
    if (hooks.prepareEmitAdjudications === undefined)
      throw new Defer("adjudicated rounds need the adjudication records");
    const prepared = hooks.prepareEmitAdjudications(
      effective,
      outcomes as readonly Row[],
      previous,
      now,
    );
    effective = prepared.effective;
    adjudicationEvents = prepared.events;
  }
  const held = hooks.evidence(effective, turn, view);
  if (held !== undefined) return held;
  if (!truthy(previous) && effective.dirty === true)
    effective = { ...effective, ...hooks.manifest(effective) };
  const lines: string[] = [];
  const ci = hooks.ci(effective, (line) => lines.push(line));
  if (typeof ci === "string") return ci;
  effective = { ...effective, ...ci.fields };
  if (truthy(record.resolves))
    effective = {
      ...effective,
      resolves: [...turn.saved, ...turn.added.map((run): unknown => run)],
    };
  if (turn.effective.result !== "clean" && !Object.hasOwn(effective, "finding_classes"))
    put(effective, "finding_classes", null);
  return { effective, adjudicationEvents, ci: { lines, failed: ci.failed, fixes: ci.fixes } };
}

function reviewRound(input: RecordInput, view: ReviewView, ports: RecordPorts): Prepared {
  const { record, rebaseFrom, mergeFrom, options, adjudicate, coordinates } = input;
  const { rows, peers } = view;
  const turn = reviewTurn(
    { record, rows, peers, rebaseFrom, mergeFrom, options, adjudicate, coordinates },
    ports.turn,
  );
  if (turn.kind === "invalid") return unchanged(invalid(turn.message));
  const step = capStep(turn.previous, turn.effective, options, coordinates, ports.cap);
  if (step.kind === "invalid") return unchanged(invalid(step.message));
  const done = tail(view, turn, step.row, step.seen, ports.tail, input.now);
  if (typeof done === "string") return unchanged(invalid(done));
  const { effective, adjudicationEvents, ci } = done;
  const { previous, earlier, n } = turn;
  const report = reportInputs(
    { record: turn.record, effective, previous, aliases: input.aliases, snapshot: step.seen },
    { entries: view.report, shadowMatch: ports.shadowMatch, redesignRounds: ports.redesignRounds },
  );
  const written = !pyEquals(effective, previous);
  const write = written
    ? append(
        input,
        ports,
        {
          ...turn,
          effective: withFindingPaths(effective, input.repoDir, ports.env),
        },
        adjudicationEvents,
      )
    : () => effective;
  const last = earlier.at(-1)?.result;
  const repeated = truthy(previous);
  const fixRound = !repeated && (last === "findings" || last === "regression");
  const flags = { written, repeated, fixRound, earlier };
  return () => {
    const row = write();
    if (typeof row === "string") return invalid(row);
    return { kind: "recorded", n, row, record: turn.record, ci, report, ...flags };
  };
}

export function recordReview(input: RecordInput, ports: RecordPorts): RecordedTurn {
  ports.write.check();
  const { record, aliases } = input;
  const names = reviewCheckoutNames(record, ports);
  const resolves: readonly unknown[] = Array.isArray(record.resolves) ? record.resolves : [];
  const runs = [record.run_id, ...resolves];
  const target = {
    targetRepos: Array.from(names),
    targetRefs: typeof record.ref === "string" ? [record.ref] : [],
    targetRunIds: runs.filter((id): id is string => typeof id === "string"),
    aliases,
    repoTransfers: ports.repoTransfers,
    legacyItemRefs: ports.legacyItemRefs,
  };
  let result: RecordedTurn;
  try {
    result = withReviewSnapshot(input.path, ports, target, (lines, current) => {
      ports.preflight?.(lines, current);
      const entries = deferBeforeLock(ports)();
      const view = reviewView(input.record, input.aliases, ports, entries, new Set(names));
      if (view.kind === "invalid") return unchanged(invalid(view.message));
      return input.record.event === "review-round"
        ? reviewRound(input, view, ports)
        : selfReview(input, view, ports);
    });
  } catch (error) {
    if (deferralReason(error) === undefined) ports.accepted?.();
    throw error;
  }
  ports.accepted?.();
  return result;
}
