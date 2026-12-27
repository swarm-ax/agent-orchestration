import { lstatSync, readdirSync } from "node:fs";

import { opaqueText, pyPrintable } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { parseInstant } from "../../supervision/text.ts";
import { deferNow } from "../selection/types.ts";
import { casefoldTrap, codexError, codexStamp } from "./codex-reset.ts";
import type { Input } from "./input.ts";
import { isMap, own } from "./listing.ts";
import { readText } from "./read.ts";

export const CODEX_MISSING = "pass readable Codex rollout JSONL files or a sessions directory";
export const CODEX_INVALID =
  "provide readable Codex rollouts with session metadata, or use App Server status in tick --snapshot";
const UUID = pythonRegex(
  String.raw`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z`,
);
const STAMP = pythonRegex(
  String.raw`^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)\Z`,
);

type State = {
  id: unknown;
  activity: ReturnType<typeof parseInstant>;
  status: string;
  outcome: string;
  turn: string | undefined;
  done: boolean;
  reset: string | undefined;
};

function differentTurn(turn: string | undefined, eventTurn: unknown): boolean {
  return (
    typeof turn === "string" &&
    turn !== "" &&
    typeof eventTurn === "string" &&
    eventTurn !== "" &&
    eventTurn !== turn
  );
}

function abortReason(payload: Record<string, unknown>): unknown {
  const reason = own(payload, "reason");
  if (reason !== undefined && reason !== null && typeof reason !== "string")
    deferNow("Codex abort reason needs Python");
  return reason;
}

function eventResult(
  payload: Record<string, unknown>,
  state: State,
  stamp: State["activity"],
  snapshot: boolean,
): [string | null, string?] {
  const kind = own(payload, "type");
  const error = own(payload, "error");
  if (!snapshot && (kind === "error" || error !== undefined)) deferNow("Codex errors need Python");
  if (kind === "error") return state.status === "running" ? codexError(payload, stamp) : [null];
  if (kind !== "task_complete" && kind !== "turn_complete" && kind !== "turn_aborted")
    return [null];
  if (isMap(error) && Object.keys(error).length !== 0) return codexError(error, stamp);
  if (state.done) return [null];
  const reason = abortReason(payload);
  return [
    kind === "turn_aborted" && reason !== "replaced" && reason !== "review_ended"
      ? "interrupted"
      : "completed",
  ];
}

function event(
  payload: Record<string, unknown>,
  state: State,
  stamp: State["activity"],
  snapshot: boolean,
): void {
  const kind = own(payload, "type");
  const eventTurn = own(payload, "turn_id");
  if (kind !== undefined && kind !== null && typeof kind !== "string")
    deferNow("Codex event kind needs Python");
  if (eventTurn !== undefined && eventTurn !== null && typeof eventTurn !== "string")
    deferNow("Codex turn ID needs Python");
  if (kind === "task_started" || kind === "turn_started") {
    state.turn = typeof eventTurn === "string" ? eventTurn : undefined;
    state.status = "running";
    state.done = false;
    return;
  }
  if (differentTurn(state.turn, eventTurn)) return;
  const [outcome, reset] = eventResult(payload, state, stamp, snapshot);
  if (outcome === null) return;
  state.status = "idle";
  state.outcome = outcome;
  state.done = true;
  state.reset = reset;
}

function tickStamp(value: unknown): State["activity"] {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !STAMP.test(value)) deferNow("Codex timestamp needs Python");
  return parseInstant(value);
}

function record(value: unknown, state: State, snapshot: boolean): void {
  if (!isMap(value)) return;
  const raw = own(value, "payload");
  const payload = isMap(raw) ? raw : {};
  const stamp = own(value, "timestamp");
  const parsed = snapshot ? codexStamp(stamp) : tickStamp(stamp);
  if (
    parsed !== undefined &&
    (state.activity === undefined || parsed.micros > state.activity.micros)
  )
    state.activity = parsed;
  const kind = own(value, "type");
  if (kind === "session_meta" && (state.id === undefined || state.id === null))
    state.id = own(payload, "id");
  if (kind === "event_msg") event(payload, state, parsed, snapshot);
}

const nonAscii = pythonRegex(String.raw`[^\x09\x0a\x0d\x20-\x7e]`);
const quoted = pythonRegex(String.raw`"(?:[^"\\]|\\.)*"`, "g");

function checkDepth(line: string): void {
  let depth = 0;
  for (const char of line.replaceAll(quoted, '""')) {
    if (char === "{" || char === "[") depth++;
    if (char === "}" || char === "]") depth--;
    if (depth > 100) deferNow("input is nested too deeply");
  }
  for (const match of line.matchAll(quoted)) {
    const token = match[0];
    if (!token.includes("\\u")) continue;
    const decoded = JSON.parse(token) as string;
    if (!decoded.isWellFormed()) deferNow("lone surrogate");
    pyPrintable(decoded.replaceAll(casefoldTrap, "X"));
  }
}

export function rollout(path: string, snapshot = false): Record<string, unknown> | undefined {
  const text = readText(path);
  if (snapshot) {
    // The original characters still reach the record parser. Only the ignore-case search needs
    // a separate guard for Python's special folds.
    try {
      opaqueText(Buffer.from(text.replaceAll(casefoldTrap, "X")), "Codex rollout");
    } catch {
      return deferNow("Codex rollout encoding needs Python");
    }
  } else if (nonAscii.test(text)) deferNow("Codex rollout encoding needs Python");
  const state: State = {
    id: undefined,
    activity: undefined,
    status: "unknown",
    outcome: "unknown",
    turn: undefined,
    done: false,
    reset: undefined,
  };
  const lines = text.split("\n");
  for (const [index, line] of lines.entries()) {
    if (line === "" && index === lines.length - 1) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      if (pythonRegex(String.raw`\b(?:NaN|Infinity)\b`).test(line))
        deferNow("Codex JSON number needs Python");
      if (index === lines.length - 1) break;
      return undefined;
    }
    if (snapshot) checkDepth(line);
    record(value, state, snapshot);
  }
  if (typeof state.id !== "string" || !UUID.test(state.id)) return undefined;
  const row: Record<string, unknown> = {
    id: state.id,
    harness: "codex",
    status: state.status,
    last_run_outcome: state.outcome,
    last_activity_at: state.activity?.iso ?? null,
  };
  if (state.reset !== undefined) row.reset_at = state.reset;
  return row;
}

export function codexInput(paths: readonly string[]): Input {
  const rows: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  let directory = false,
    invalid = 0;
  for (const path of paths) {
    let stat;
    try {
      stat = lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { fault: CODEX_MISSING };
      return deferNow("Codex input access needs Python");
    }
    if (stat.isSymbolicLink()) deferNow("Codex input link needs Python");
    if (stat.isDirectory()) {
      directory = true;
      let entries: string[];
      try {
        entries = readdirSync(path);
      } catch {
        return deferNow("Codex sessions access needs Python");
      }
      if (entries.length > 0) deferNow("Codex sessions traversal needs Python");
    } else if (stat.isFile()) {
      if (seen.has(path)) continue;
      seen.add(path);
      const row = rollout(path);
      if (row === undefined) invalid++;
      else rows.push(row);
    } else return { fault: CODEX_MISSING };
  }
  if (rows.length === 0 && (seen.size > 0 || !directory)) return { fault: CODEX_INVALID };
  if (invalid > 0) deferNow("Codex skipped rollout notes need Python");
  return {
    rows: () => rows,
    listing: directory ? { harness: "codex", coverage: "open" } : {},
    plain: { raw: rows, texts: ["harness"], stamps: ["last_activity_at"] },
  };
}
