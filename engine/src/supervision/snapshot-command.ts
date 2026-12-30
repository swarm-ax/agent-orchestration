// The snapshot contract of `preferences.supervision.snapshot_command` (#1580), documented in
// docs/agents/fleet-supervisor.md. A null or absent flag is unknown and reads as false (not
// blocked, not awaited): toward an alert, never toward silence. A defect is one failure, never a
// partial or quiet snapshot.
import {
  isArgv,
  runAdapter,
  type AdapterFailure,
  type CommandSettings,
  type Env,
} from "./adapter-command.ts";
import { parseInstant } from "./text.ts";

const SCHEMA = 1;
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const SNAPSHOT_SECONDS = 20;
const MAX_AGE_SECONDS = 300;

type Row = Record<string, unknown>;

export interface SnapshotThread extends Row {
  id: string;
  status: string;
  blockedOnWait: boolean;
  waitingForInput: boolean;
  pendingTasks: (Row & { id: string; awaited: boolean })[];
  children: Row[];
}

export interface ContractSnapshot {
  takenAt: string;
  source: { kind: string; version: string };
  threads: SnapshotThread[];
}

export type SnapshotResult =
  | { ok: true; snapshot: ContractSnapshot }
  | { ok: false; failure: AdapterFailure };

const isRow = (value: unknown): value is Row =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
const absent = (value: unknown): boolean => value === undefined || value === null;
const flag = (value: unknown): boolean => absent(value) || typeof value === "boolean";
const instant = (value: unknown) => {
  const found = parseInstant(value);
  return found?.offset === true ? found : undefined;
};

const failed = (code: string, reason: string): SnapshotResult => ({
  ok: false,
  failure: { code: `snapshot-${code}`, reason },
});

function list(value: unknown, valid: (entry: Row) => boolean): Row[] | undefined {
  if (absent(value)) return [];
  if (!Array.isArray(value)) return undefined;
  const rows = value.filter((entry): entry is Row => isRow(entry) && valid(entry));
  return rows.length === value.length ? rows : undefined;
}

function thread(value: unknown): SnapshotThread | undefined {
  if (!isRow(value) || !isText(value.id) || !isText(value.status)) return undefined;
  if (!flag(value.blockedOnWait) || !flag(value.waitingForInput)) return undefined;
  if (!absent(value.updatedAt) && instant(value.updatedAt) === undefined) return undefined;
  if (!absent(value.parentId) && !isText(value.parentId)) return undefined;
  const tasks = list(value.pendingTasks, (task) => isText(task.id) && flag(task.awaited));
  const children = list(value.children, (child) => isText(child.id) && isText(child.status));
  if (tasks === undefined || children === undefined) return undefined;
  return {
    ...value,
    id: value.id,
    status: value.status,
    blockedOnWait: value.blockedOnWait === true,
    waitingForInput: value.waitingForInput === true,
    pendingTasks: tasks.map((task) => ({
      ...task,
      id: task.id as string,
      awaited: task.awaited === true,
    })),
    children,
  };
}

/** `text` checked against the contract; `takenAt` may differ from `nowMs` by `maxAgeSeconds`. */
export function validateSnapshot(
  text: string,
  nowMs: number,
  maxAgeSeconds: number,
): SnapshotResult {
  let data: unknown;
  try {
    data = JSON.parse(text) as unknown;
  } catch {
    return failed("invalid-json", "stdout is not one JSON document");
  }
  if (!isRow(data)) return failed("invalid-shape", "the document is not an object");
  if (data.schema !== SCHEMA) return failed("schema-mismatch", `schema must be ${SCHEMA}`);
  const { source, takenAt, threads } = data;
  if (!isRow(source) || !isText(source.kind))
    return failed("invalid-shape", "source.kind is missing");
  const version = Number.isSafeInteger(source.version) ? String(source.version) : source.version;
  if (!isText(version)) return failed("invalid-shape", "source.version is missing");
  if (source.complete !== true) return failed("incomplete", "source.complete is not true");
  const taken = instant(takenAt);
  if (taken === undefined || typeof takenAt !== "string")
    return failed("stale", "takenAt is missing or not an ISO timestamp with an offset");
  if (Math.abs(nowMs - taken.micros / 1000) > maxAgeSeconds * 1000)
    return failed("stale", `takenAt is more than ${maxAgeSeconds}s from now`);
  if (!Array.isArray(threads)) return failed("invalid-shape", "threads is not a list");
  const rows: SnapshotThread[] = [];
  for (const [index, value] of threads.entries()) {
    const row = thread(value);
    if (row === undefined) return failed("invalid-shape", `threads[${index}] is invalid`);
    rows.push(row);
  }
  const from = { kind: source.kind, version };
  return { ok: true, snapshot: { takenAt, source: from, threads: rows } };
}

/** Run the configured snapshot command (20 s deadline, 300 s maximum age) and validate it. */
export function runSnapshotCommand(
  settings: CommandSettings,
  env: Env,
  clock: () => number = Date.now,
  timeoutSeconds: number = SNAPSHOT_SECONDS,
  extra: readonly string[] = [],
): SnapshotResult {
  if (settings.invalid !== undefined) return { ok: false, failure: settings.invalid };
  if (settings.command === undefined)
    return failed("command-missing", "set preferences.supervision.snapshot_command");
  const run = runAdapter("snapshot", [...settings.command, ...extra], {
    env,
    timeoutSeconds,
    maxBytes: MAX_SNAPSHOT_BYTES,
  });
  if (!run.ok) return run;
  return validateSnapshot(run.stdout, clock(), MAX_AGE_SECONDS);
}

/**
 * One thread, for a caller that must not fail (a stop hook): the command runs with `--thread <id>`
 * appended and prints the same contract. Anything wrong, or no row for `id`, is "unknown".
 */
export function threadSnapshot(
  settings: CommandSettings,
  env: Env,
  id: string,
  clock: () => number = Date.now,
  timeoutSeconds: number = SNAPSHOT_SECONDS,
): SnapshotThread | "unknown" {
  if (!isArgv([id])) return "unknown";
  try {
    const got = runSnapshotCommand(settings, env, clock, timeoutSeconds, ["--thread", id]);
    if (!got.ok) return "unknown";
    for (const row of got.snapshot.threads) if (row.id === id) return row;
  } catch {
    return "unknown";
  }
  return "unknown";
}
