// `_codex_turns` of a rollout (orch_usage.py), and the session readings it shares with the Claude
// parser. Anything the two languages could read differently defers the run.
import { pythonRegex } from "../../parity/regex.ts";
import { floatRepr } from "../landing/forge/py-json.ts";
import { parseJson } from "../selection/io.ts";
import { deferNow } from "../selection/types.ts";
import { runKey } from "../shared/run-id.ts";
import { textOf } from "./files.ts";
import { words } from "./result.ts";

export { deferNow, floatRepr, parseJson };
export { Deferral } from "../shared/result.ts";

/** Validate decoded characters but hash the exact spelling supplied by the harness. */
export function validRunId(value: unknown): value is string {
  return runKey(value) !== undefined;
}

export type Obj = Record<string, unknown>;
export type Observation = {
  run: string | undefined;
  thread?: unknown;
  ended?: unknown;
  model?: unknown;
  tier?: unknown;
  provider?: unknown;
  driver?: unknown;
  requested?: unknown;
  started?: unknown;
  window?: number | undefined;
  sidechain?: boolean;
  orchestrator?: boolean;
  metrics: Record<string, number | undefined>;
};

const BLANK = pythonRegex(String.raw`^[\t\r\x0b\x0c ]*\Z`);
const STAMP = pythonRegex(
  String.raw`^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(\.[0-9]{1,6})?(Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\Z`,
);

/** `_map`: a JSON object, or empty. `parseJson` wraps floats in an object, which is not one. */
export function map(value: unknown): Obj {
  const plain = typeof value === "object" && value !== null && !Array.isArray(value);
  return plain && !Object.hasOwn(value, "\u0000float") ? (value as Obj) : {};
}

/** `_metric`: a non-negative integer; one a double cannot hold exactly stays in Python. */
export function metric(value: unknown, min = 0): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) return undefined;
  return value <= Number.MAX_SAFE_INTEGER ? value : deferNow("a counter needs Python integers");
}

export type Instant = { iso: string; ms: number; micros: number };
export type RecordEvidence = (
  session: unknown,
  cwd: unknown,
  model: unknown,
  when: unknown,
) => void;

/** `_stamp(value)` without deferring: returns `undefined` for non-ISO or naive timestamps. */
export function tryStampOf(value: unknown): Instant | undefined {
  if (typeof value !== "string") return undefined;
  const match = STAMP.exec(value);
  if (match === null) return undefined;
  const [, clock = "", fraction = "", zone = ""] = match;
  const seconds = Date.parse(`${clock}Z`);
  if (
    clock.startsWith("0000") ||
    Number.isNaN(seconds) ||
    !new Date(seconds).toISOString().startsWith(clock)
  )
    return undefined;
  const micros = Number(fraction.slice(1).padEnd(6, "0"));
  const offset = zone === "Z" || zone === "-00:00" ? "+00:00" : zone;
  const tail = micros === 0 ? "" : `.${String(micros).padStart(6, "0")}`;
  return { iso: `${clock}${tail}${offset}`, ms: Date.parse(`${clock}${offset}`), micros };
}

/** `_stamp(value)`, as its `isoformat()` and its instant; a naive or odd text defers. */
export function stampOf(value: unknown): Instant | undefined {
  if (typeof value !== "string") return undefined;
  return tryStampOf(value) ?? deferNow("a timestamp needs Python");
}

/** `_duration`: whole milliseconds, rounded down; a negative span is unknown. */
function duration(started: unknown, ended: unknown): number | undefined {
  const [from, to] = [stampOf(started), stampOf(ended)];
  if (from === undefined || to === undefined) return undefined;
  return metric(to.ms - from.ms + Math.floor((to.micros - from.micros) / 1000));
}

export function rowsOf(bytes: Buffer): Obj[] {
  const text = textOf(bytes, bytes.length) ?? deferNow("a session file is not UTF-8");
  // BytesIO splits only on LF. CR is JSON whitespace, never a second record boundary.
  return text
    .split("\n")
    .filter((line) => !BLANK.test(line))
    .map((line) => map(parseJson(line) ?? deferNow("an incomplete session file")));
}

type Counters = readonly (number | undefined)[];
type Turn = {
  id: string;
  started: unknown;
  tier: unknown;
  model: unknown;
  window: number | undefined;
  totals: Counters | undefined;
  latest: Obj;
};

const TURN_COUNTERS = words(
  "input_tokens output_tokens cached_input_tokens cache_write_input_tokens",
);
const ENDED = words("task_complete turn_complete turn_aborted");

/** A turn ID is compared and hashed as text; other JSON values compare differently in Python. */
function turnId(value: unknown): string | undefined {
  if (value === undefined || value === null || typeof value === "string") return value ?? undefined;
  return deferNow("a turn ID needs Python");
}

/** `_delta`: what one token count adds to the running turn. */
function delta(current?: number, previous?: number, last?: number): number | undefined {
  if (current === undefined) return undefined;
  if (previous !== undefined && current >= previous) return current - previous;
  return current === last ? current : undefined;
}

function observe(
  turn: Turn,
  row: Obj,
  payload: Obj,
  thread: unknown,
  sidechain: boolean,
): Observation {
  const [input, output, cached, written] = turn.totals ?? [];
  return {
    run: turn.id,
    thread,
    ended: row.timestamp,
    model: turn.model,
    tier: turn.tier,
    started: turn.started,
    window: turn.window,
    sidechain,
    metrics: {
      input_tokens: input,
      output_tokens: output,
      cached_input_tokens: cached,
      cache_write_input_tokens: written,
      context_input_tokens: metric(turn.latest.input_tokens),
      context_cached_input_tokens: metric(turn.latest.cached_input_tokens),
      duration_ms: metric(payload.duration_ms) ?? duration(turn.started, row.timestamp),
    },
  };
}

/** One `token_count` event; returns the cumulative counters the next one is measured from. */
function countTokens(turn: Turn | undefined, info: Obj, previous?: Counters): Counters | undefined {
  const last = map(info.last_token_usage);
  const total = map(info.total_token_usage);
  const counters = TURN_COUNTERS.map((name) => metric(total[name]));
  const tail = TURN_COUNTERS.map((name) => metric(last[name]));
  const empty = Object.keys(total).length === 0;
  const next = empty ? previous : counters;
  if (turn === undefined) return next;
  turn.window = metric(info.model_context_window, 1) ?? turn.window;
  const repeat = !empty && counters.every((value, at) => previous?.[at] === value);
  if (previous !== undefined && repeat) return next;
  turn.latest = last;
  // A new accumulator starts at the last request; a resumed turn starts from the previous one.
  const fresh = turn.totals === undefined && counters.every((value, at) => value === tail[at]);
  const { totals } = turn;
  turn.totals = counters.map((value, at) => {
    const step = delta(value, fresh ? undefined : previous?.[at], tail[at]);
    const sum = totals === undefined ? 0 : totals[at];
    return sum === undefined || step === undefined ? undefined : metric(sum + step);
  });
  return next;
}

function startTurn(
  payload: Obj,
  started: unknown,
  tier: unknown,
  thread: unknown,
  cwd: unknown,
  subagent: boolean,
  record?: RecordEvidence,
): Turn | undefined {
  const id = turnId(payload.turn_id);
  const window = metric(payload.model_context_window, 1);
  if (id === undefined || id === "") return undefined;
  if (record !== undefined && !subagent) {
    // An exact session can reserve its window before model evidence arrives.
    record(thread, cwd, undefined, started);
  }
  return { id, started, tier, window, model: null, totals: undefined, latest: {} };
}

/** `_codex_turns`: one observation per completed turn, from cumulative token counts. */
export function codexTurns(rows: Obj[], record?: RecordEvidence): Observation[] {
  const out: Observation[] = [];
  let turn: Turn | undefined;
  let previous: Counters | undefined;
  let thread: unknown;
  let cwd: unknown;
  let tier: unknown;
  let subagent = false;
  let orchestrator = false;
  for (const row of rows) {
    const payload = map(row.payload);
    if (row.type === "session_meta") {
      thread = payload.id;
      cwd = payload.cwd;
      subagent = Object.hasOwn(map(payload.source), "subagent");
      orchestrator = !subagent && payload.role === "orchestrator";
    }
    if (row.type === "turn_context" && turn !== undefined && turnId(payload.turn_id) === turn.id) {
      turn.model = payload.model;
      if (record !== undefined && !subagent) record(thread, cwd, turn.model, turn.started);
    }
    if (row.type !== "event_msg") continue;
    const kind = payload.type;
    if (kind === "thread_settings_applied") tier = map(payload.thread_settings).service_tier;
    else if (kind === "task_started" || kind === "turn_started") {
      turn = startTurn(payload, row.timestamp, tier, thread, cwd, subagent, record);
    } else if (kind === "token_count") {
      const info = map(payload.info);
      if (Object.keys(info).length > 0) previous = countTokens(turn, info, previous);
    } else if (
      typeof kind === "string" &&
      ENDED.includes(kind) &&
      turn !== undefined &&
      turnId(payload.turn_id) === turn.id
    ) {
      out.push({
        ...observe(turn, row, payload, thread, subagent),
        ...(orchestrator ? { orchestrator: true } : {}),
      });
      turn = undefined;
    }
  }
  return out;
}
