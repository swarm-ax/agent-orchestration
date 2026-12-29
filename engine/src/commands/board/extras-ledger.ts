// The ledger checks `board_cmd` still defers to Python (storage, malformed rows, and model events
// on text reports). Backlog ranking rows are handled by `boardBacklog`.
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
const EVENTS = ["select", ...MODEL_EVENTS];
/** A line that holds none of these cannot trigger a model-event or JSON-syntax deferral. */
const MAYBE = pythonRegex(
  String.raw`model-|capability-quarantine|effort-promotion|executed_model|NaN|Infinity|\x00|^\ufeff|\\`,
);
/** What `json.loads` may read and `JSON.parse` rejects. */
const UNLIKE = pythonRegex(String.raw`NaN|Infinity|\x00|^\ufeff`);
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

function inspect(row: Row, sightings: Map<string, Sighting>, now: number): void {
  const { event } = row;
  if (typeof event === "string" && MODEL_EVENTS.includes(event)) {
    const stamp = instant(row.ts);
    if (stamp !== undefined && stamp >= now - DAY && stamp <= now)
      deferNow("model events need Python");
  }
  if (event === "select") sight(sightings, row, now);
}

export function quietLedger(assets: YamlMap, path: string, now: number, json = false): void {
  checkStorage(assets);
  if (preference(assets, "ledger.layout") === "split") deferNow("split ledger needs Python");
  const sightings = new Map<string, Sighting>();
  for (const { text } of ledgerLines(path, { events: EVENTS })) {
    if (!MAYBE.test(text)) continue;
    const row = parsed(text);
    if (row !== undefined && !json) inspect(row, sightings, now);
  }
  if (!json && [...sightings.values()].some((seen) => seen.changed && seen.recent))
    deferNow("model events need Python");
}
