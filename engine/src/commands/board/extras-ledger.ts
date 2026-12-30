// The ledger rows behind `board_cmd`: whether one adds backlog evidence, which the ranking reads,
// and whether one adds a model event, which is not ported and defers.
import { rowTruthy } from "../../backlog/distinct.ts";
import { backlogRows } from "../../backlog/host-files.ts";
import { UnsupportedBacklog } from "../../backlog/identity.ts";
import { preference } from "../../core/assets.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { checkStorage } from "../ledger/log-assets.ts";
import { ledgerLines } from "../ledger/reader.ts";
import { deferNow } from "../selection/types.ts";
import { seconds } from "./board-plans.ts";

export { checkPriorityPolicy } from "./extras-worktree.ts";

const MODEL_EVENTS = [
  "model-open",
  "model-rollback",
  "model-snapshot",
  "model-drift",
  "capability-quarantine",
  "effort-promotion",
];
const EVENTS = ["friction", "failure", "complete", "select", ...MODEL_EVENTS];
/** `BACKLOG_EVENTS` (orch_selection_history.py): every row the reconciliation reads. */
const RECONCILE_EVENTS = [
  ...EVENTS,
  "filing",
  "retro-upstream",
  "review-round",
  "review-cap",
  "escalate",
  "gate",
  "dispatch",
  "dispatch-exempt",
  "dispatch-hold",
];
const FAILED = new Set<unknown>(["failed", "quota", "stall", "rework"]);
/** A line that holds none of these cannot add a line to the report. */
const MAYBE = pythonRegex(
  String.raw`friction|failure|failed|quota|stall|rework|model-|capability-quarantine|effort-promotion|executed_model|filing|retro-upstream|\\`,
);
const RECONCILE_MAYBE = pythonRegex(
  String.raw`friction|failure|failed|quota|stall|rework|model-|capability-quarantine|effort-promotion|executed_model|filing|retro-upstream|issue|signature|#|\\`,
);
/** What `json.loads` may read and `JSON.parse` rejects. */
const UNLIKE = pythonRegex(String.raw`NaN|Infinity|\x00|^\ufeff`);
const FUTURE_FORM = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,6})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\Z`,
);
/** The `ref` forms `issue_ref(legacy=True)` reads. */
const ISSUE_REF = pythonRegex(
  String.raw`^\s*(?:(?:(?:[\w.-]+/)?[\w.-]+)?#|https://(?:redirect\.)?github\.com/[^/]+/[^/]+/issues/|https:-github\.com-[\w.-]+-issues-)[1-9][0-9]{0,9}/?\s*\Z`,
  "i",
);
const DAY = 86_400;

type Row = Record<string, unknown>;
type Sighting = { snapshot: string; changed: boolean; recent: boolean };

function parsed(text: string): Row | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return UNLIKE.test(text) ? deferNow("ledger row needs Python") : undefined;
  }
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Row)
    : undefined;
}

/** `_ts` of a row; `undefined` where Python reads no instant. */
function instant(ts: unknown): number | undefined {
  if (ts === undefined || ts === null) return undefined;
  return typeof ts === "string" ? seconds(ts) : deferNow("timestamp form needs Python");
}

/** One select's dated model snapshot: a change within a day is a model event. */
function sight(sightings: Map<string, Sighting>, row: Row, now: number): void {
  const { model, executed_model: snapshot, provider, verified } = row;
  if (verified === false || typeof model !== "string" || model === "") return;
  if (typeof snapshot !== "string") return;
  const stamp = instant(row.ts);
  if (stamp === undefined || stamp > now) return;
  const key = JSON.stringify([provider ?? "", model]);
  const seen = sightings.get(key) ?? { snapshot, changed: false, recent: false };
  seen.changed ||= seen.snapshot !== snapshot;
  seen.recent ||= stamp >= now - DAY;
  sightings.set(key, seen);
}

function future(row: Row, now: number): boolean {
  if (typeof row.ts !== "string" || !FUTURE_FORM.test(row.ts)) return false;
  const stamp = seconds(row.ts);
  return stamp !== undefined && stamp > now;
}

// Future events cannot contribute to backlog ranking or child-health windows.
const futureBacklog = (row: Row, now: number): boolean =>
  (row.event === "friction" || row.event === "failure" || row.event === "complete") &&
  future(row, now);

const attributable = (row: Row): boolean =>
  ["signature", "issue", "group", "cause"].some((k) => rowTruthy(row[k])) ||
  (typeof row.ref === "string" && (row.ref.includes("#") || row.ref.includes("/issues/")));

/** A dated row whose `ref` names an issue adds reach or cost to it in the ranking. */
const refersToIssue = (row: Row): boolean =>
  row.unlinked !== true &&
  row.ts !== undefined &&
  row.ts !== null &&
  typeof row.ref === "string" &&
  ISSUE_REF.test(row.ref);

/** A completion that did not succeed. */
function unsuccessful({ event, outcome, failure_class: failure }: Row): boolean {
  if (event !== "complete") return false;
  return FAILED.has(outcome) || (failure !== undefined && failure !== null && failure !== "");
}

/** A row the ranking that follows a reconciliation would read. */
const rankedByReconcile = (row: Row): boolean =>
  row.event === "failure" ||
  unsuccessful(row) ||
  (row.event === "friction" && attributable(row)) ||
  row.event === "filing" ||
  row.event === "retro-upstream";

/** Whether the row is backlog evidence, and whether it can add an unported model event. */
function inspect(row: Row, sightings: Map<string, Sighting>, now: number): boolean {
  const { event } = row;
  if (event === "friction" || event === "failure" || unsuccessful(row)) return true;
  if (typeof event === "string" && MODEL_EVENTS.includes(event)) {
    const stamp = instant(row.ts);
    if (stamp !== undefined && stamp >= now - DAY && stamp <= now)
      deferNow("model events need Python");
  }
  if (event === "select") sight(sightings, row, now);
  return false;
}

function inspectReconcile(row: Row, now: number, futureEvent: boolean): boolean {
  const ranks = !futureEvent && rankedByReconcile(row);
  if (rowTruthy(row.signature)) deferNow("backlog reconciliation needs Python");
  // Python's live ledger reconciliation reads `issue`. The quiet-only route still cannot
  // account for effects on its ordering from a dated `ref` without the shared ranker.
  if ((rowTruthy(row.issue) || (!ranks && refersToIssue(row))) && !future(row, now))
    deferNow("backlog reconciliation needs Python");
  return ranks;
}

type LedgerEvidence = { evidence: boolean; ranking: boolean };

/** Admit the ledger before staging any reconcile or report writes. */
export function quietRows(rows: Iterable<Row>, now: number, reconcile = false): LedgerEvidence {
  const sightings = new Map<string, Sighting>();
  let evidence = false;
  let ranking = false;
  for (const row of rows) {
    const futureEvent = futureBacklog(row, now);
    if (reconcile) ranking = inspectReconcile(row, now, futureEvent) || ranking;
    if (!futureEvent && inspect(row, sightings, now)) evidence = true;
  }
  if ([...sightings.values()].some((seen) => seen.changed && seen.recent))
    deferNow("model events need Python");
  return { evidence, ranking };
}

function* candidates(path: string, reconcile: boolean): Generator<Row> {
  for (const { text } of ledgerLines(path, { events: reconcile ? RECONCILE_EVENTS : EVENTS })) {
    if (!(reconcile ? RECONCILE_MAYBE : MAYBE).test(text)) continue;
    const row = parsed(text);
    if (row !== undefined) yield row;
  }
}

/** Whether the ledger holds backlog evidence. */
export function quietLedger(
  assets: YamlMap,
  path: string,
  now: number,
  reconcile = false,
): LedgerEvidence {
  checkStorage(assets);
  if (preference(assets, "ledger.layout") === "split") deferNow("split ledger needs Python");
  return quietRows(candidates(path, reconcile), now, reconcile);
}

// The streaming backlog reader accepts an environment for archive-cache writes. Board admission
// uses the same no-write call with the whole-file reader, which ignores the optional environment.
const readRankRows: (path: string, env: NodeJS.ProcessEnv) => ReturnType<typeof backlogRows> =
  backlogRows;

export function rankingRows(path: string, env: NodeJS.ProcessEnv): ReturnType<typeof backlogRows> {
  try {
    return readRankRows(path, { ...env, AO_LEDGER_CACHE: "0" });
  } catch (error) {
    if (error instanceof UnsupportedBacklog) deferNow(error.message);
    throw error;
  }
}
