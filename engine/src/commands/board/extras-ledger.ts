// The ledger rows behind the backlog ranking lines and model events of `board_cmd`, which are not
// ported: a row that could add one defers.
import { preference } from "../../core/assets.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { checkStorage } from "../ledger/log-assets.ts";
import { ledgerLines } from "../ledger/reader.ts";
import { deferNow } from "../selection/types.ts";
import { seconds } from "./board-plans.ts";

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
  String.raw`friction|failure|failed|quota|stall|rework|model-|capability-quarantine|effort-promotion|executed_model|\\`,
);
/** What `json.loads` may read and `JSON.parse` rejects. */
const UNLIKE = pythonRegex(String.raw`NaN|Infinity|\x00|^\ufeff`);
const DAY = 86_400;

type Row = Record<string, unknown>;
type Sighting = { snapshot: string; changed: boolean; recent: boolean };

export function parsed(text: string): Row | undefined {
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

function inspect(row: Row, sightings: Map<string, Sighting>, now: number): void {
  const { event } = row;
  const failure = row.failure_class;
  if (event === "friction" || event === "failure") deferNow("backlog ranking needs Python");
  if (
    event === "complete" &&
    (FAILED.has(row.outcome) || (failure !== undefined && failure !== null && failure !== ""))
  )
    deferNow("backlog ranking needs Python");
  if (typeof event === "string" && MODEL_EVENTS.includes(event)) {
    const stamp = instant(row.ts);
    if (stamp !== undefined && stamp >= now - DAY && stamp <= now)
      deferNow("model events need Python");
  }
  if (event === "select") sight(sightings, row, now);
}

export function quietLedger(assets: YamlMap, path: string, now: number): void {
  checkStorage(assets);
  if (preference(assets, "ledger.layout") === "split") deferNow("split ledger needs Python");
  const sightings = new Map<string, Sighting>();
  for (const { text } of ledgerLines(path, { events: EVENTS })) {
    if (!MAYBE.test(text)) continue;
    const row = parsed(text);
    if (row !== undefined) inspect(row, sightings, now);
  }
  if ([...sightings.values()].some((seen) => seen.changed && seen.recent))
    deferNow("model events need Python");
}
