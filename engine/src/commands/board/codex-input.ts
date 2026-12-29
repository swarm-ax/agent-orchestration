import { lstatSync, readdirSync, realpathSync, type Dirent } from "node:fs";
import { join } from "node:path";

import { opaqueText, pyPrintable } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import type { Instant } from "../../supervision/text.ts";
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

type State = {
  id: unknown;
  activity: Instant | undefined;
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

function eventResult(
  payload: Record<string, unknown>,
  state: State,
  stamp: State["activity"],
): [string | null, string?] {
  const kind = own(payload, "type");
  const error = own(payload, "error");
  if (kind === "error") return state.status === "running" ? codexError(payload, stamp) : [null];
  if (kind !== "task_complete" && kind !== "turn_complete" && kind !== "turn_aborted")
    return [null];
  if (isMap(error) && Object.keys(error).length !== 0) return codexError(error, stamp);
  if (state.done) return [null];
  const reason = own(payload, "reason");
  return [
    kind === "turn_aborted" && reason !== "replaced" && reason !== "review_ended"
      ? "interrupted"
      : "completed",
  ];
}

function event(payload: Record<string, unknown>, state: State, stamp: State["activity"]): void {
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
  const [outcome, reset] = eventResult(payload, state, stamp);
  if (outcome === null) return;
  state.status = "idle";
  state.outcome = outcome;
  state.done = true;
  state.reset = reset;
}

function record(value: unknown, state: State): void {
  if (!isMap(value)) return;
  const raw = own(value, "payload");
  const payload = isMap(raw) ? raw : {};
  const parsed = codexStamp(own(value, "timestamp"));
  if (
    parsed !== undefined &&
    (state.activity === undefined || parsed.micros > state.activity.micros)
  )
    state.activity = parsed;
  const kind = own(value, "type");
  if (kind === "session_meta" && (state.id === undefined || state.id === null))
    state.id = own(payload, "id");
  if (kind === "event_msg") event(payload, state, parsed);
}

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

export function rollout(path: string): Record<string, unknown> | undefined {
  const text = readText(path);
  // Python's json.loads(bytes) detects UTF-16 without a BOM from a NUL in the first two bytes.
  if (text.slice(0, 2).includes("\0")) return deferNow("Codex rollout encoding needs Python");
  // The original characters still reach the record parser. Only the ignore-case search needs
  // a separate guard for Python's special folds.
  try {
    opaqueText(Buffer.from(text.replaceAll(casefoldTrap, "X")), "Codex rollout");
  } catch {
    return deferNow("Codex rollout encoding needs Python");
  }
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
    checkDepth(line);
    record(value, state);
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

const ROLLOUT_PREFIX = "rollout-";
const ROLLOUT_SUFFIX = ".jsonl";

const isRolloutFile = (name: string): boolean =>
  name.startsWith(ROLLOUT_PREFIX) && name.endsWith(ROLLOUT_SUFFIX);

function compareCodePoints(left: string, right: string): number {
  const rightPoints = right[Symbol.iterator]();
  for (const point of left) {
    const next = rightPoints.next();
    if (next.done === true) return 1;
    if (point !== next.value) return (point.codePointAt(0) ?? 0) - (next.value.codePointAt(0) ?? 0);
  }
  return rightPoints.next().done === true ? 0 : -1;
}

function rolloutThreadId(name: string): string {
  const stem = name.slice(ROLLOUT_PREFIX.length);
  const rest = Array.from(stem).slice(20).join("");
  const withoutSuffix = rest.endsWith(ROLLOUT_SUFFIX)
    ? rest.slice(0, -ROLLOUT_SUFFIX.length)
    : rest;
  return withoutSuffix.split("_", 1)[0] ?? "";
}

function addRealFile(files: Set<string>, path: string, accessReason: string): void {
  try {
    files.add(realpathSync(path));
  } catch {
    deferNow(accessReason);
  }
}

function walkCodexDir(
  root: string,
  wantedIds: ReadonlySet<string> | undefined,
  files: Set<string>,
): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return deferNow("Codex sessions access needs Python");
  }
  const dirs: string[] = [];
  const names: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() && isRolloutFile(entry.name))
      deferNow("Codex input link needs Python");
    if (entry.isDirectory()) dirs.push(entry.name);
    else if (entry.isFile() && isRolloutFile(entry.name)) names.push(entry.name);
  }
  for (const name of names.sort(compareCodePoints)) {
    if (wantedIds === undefined || wantedIds.has(rolloutThreadId(name)))
      addRealFile(files, join(root, name), "Codex sessions access needs Python");
  }
  for (const dir of dirs.sort(compareCodePoints)) walkCodexDir(join(root, dir), wantedIds, files);
}

function collectCodexFiles(
  paths: readonly string[],
  wantedIds: ReadonlySet<string> | undefined,
): { files: Set<string>; directory: boolean } | { fault: string } {
  const files = new Set<string>();
  let directory = false;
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
      walkCodexDir(path, wantedIds, files);
    } else if (stat.isFile()) {
      addRealFile(files, path, "Codex input access needs Python");
    } else return { fault: CODEX_MISSING };
  }
  return { files, directory };
}

export function codexInput(paths: readonly string[], wantedIds?: ReadonlySet<string>): Input {
  const collected = collectCodexFiles(paths, wantedIds);
  if ("fault" in collected) return collected;
  const rows: Record<string, unknown>[] = [];
  let invalid = 0;
  for (const path of collected.files) {
    const row = rollout(path);
    if (row === undefined) invalid++;
    else rows.push(row);
  }
  if (rows.length === 0 && (collected.files.size > 0 || !collected.directory))
    return { fault: CODEX_INVALID };
  const notes = invalid === 0 ? [] : [`skipped ${invalid} unreadable or invalid Codex rollout(s)`];
  return {
    rows: () => rows,
    listing: collected.directory ? { harness: "codex", coverage: "open" } : {},
    plain: { raw: rows, texts: ["harness"], stamps: ["last_activity_at", "reset_at"] },
    ...(notes.length === 0 ? {} : { notes }),
  };
}
