// The ledger rows behind `board_cmd`: whether one adds backlog evidence, which the ranking reads,
// and whether one adds a model event, which is not ported and defers.
import { dirname, join, resolve } from "node:path";

import { backlogRows, forgeCacheBytes, type Saves } from "../../backlog/host-files.ts";
export { forgeCacheBytes };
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
const FAILED = new Set<unknown>(["failed", "quota", "stall", "rework"]);
/** A line that holds none of these cannot add a line to the report. */
const MAYBE = pythonRegex(
  String.raw`friction|failure|failed|quota|stall|rework|model-|capability-quarantine|effort-promotion|executed_model|filing|retro-upstream|\\`,
);
/** What `json.loads` may read and `JSON.parse` rejects. */
const UNLIKE = pythonRegex(String.raw`NaN|Infinity|\x00|^\ufeff`);
const FUTURE_FORM = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,6})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\Z`,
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

/** A completion that did not succeed. */
function unsuccessful({ event, outcome, failure_class: failure }: Row): boolean {
  if (event !== "complete") return false;
  return FAILED.has(outcome) || (failure !== undefined && failure !== null && failure !== "");
}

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

/** Admit the ledger before staging any reconcile or report writes. */
export function quietRows(rows: Iterable<Row>, now: number): boolean {
  const sightings = new Map<string, Sighting>();
  let evidence = false;
  for (const row of rows) {
    if (!futureBacklog(row, now) && inspect(row, sightings, now)) evidence = true;
  }
  if ([...sightings.values()].some((seen) => seen.changed && seen.recent))
    deferNow("model events need Python");
  return evidence;
}

function* candidates(path: string): Generator<Row> {
  for (const { text } of ledgerLines(path, { events: EVENTS })) {
    if (!MAYBE.test(text)) continue;
    const row = parsed(text);
    if (row !== undefined) yield row;
  }
}

export function admitBoardLedger(assets: YamlMap): void {
  checkStorage(assets);
  if (preference(assets, "ledger.layout") === "split") deferNow("split ledger needs Python");
}

/** Whether the ledger holds backlog evidence. */
export function quietLedger(path: string, now: number): boolean {
  return quietRows(candidates(path), now);
}

// Admission passes no `saves`, so it reads the ledger and writes no cache.
export function rankingRows(
  path: string,
  env: NodeJS.ProcessEnv,
  saves: Saves = [],
): ReturnType<typeof backlogRows> {
  try {
    return backlogRows(path, env, saves);
  } catch (error) {
    if (error instanceof UnsupportedBacklog) deferNow(error.message);
    throw error;
  }
}

export function readBoardLedger(
  env: { cwd: string; assetsPath: string; saves: Saves },
  vars: NodeJS.ProcessEnv,
): ReturnType<typeof backlogRows> {
  return rankingRows(
    join(dirname(resolve(env.cwd, env.assetsPath)), "ledger.jsonl"),
    vars,
    env.saves,
  );
}
