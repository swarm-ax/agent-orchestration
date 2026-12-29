import { fromCwd, readBounded, textOf } from "../ops/files.ts";
import { parseFlagsWith, type Spec } from "../shared/argv.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { runKey } from "../shared/run-id.ts";
import {
  LAUNCH_KEY,
  OWNER_RE,
  PLAIN_RUN_ID,
  SUSPICIOUS_REPO,
  THREAD_HARNESS,
  WORK_TYPE,
} from "./dispatch-selection.ts";
import * as m from "./item-meta.ts";
import {
  applyMilestone,
  applyTerminal,
  conflictGate,
  dump,
  formatOutput,
  receipts,
  rowFields,
  runConflictGates,
  SESSION_ID,
  storedTags,
  transition,
  writeAtomic,
  type LifecycleEvent,
  type Receipt,
} from "./lifecycle-apply.ts";
import {
  editPlan,
  locateNamed,
  plainName,
  scanPlanText,
  type Edit,
  type Plan,
  type PlansEnv,
} from "./plan-file.ts";
import { isClosed, itemsLayout, stateKind, Unsupported } from "./table.ts";

const MAX_BYTES = 1024 * 1024;
const SPEC: Spec = {
  command: "item",
  valued: { "--event-file": null, "--snapshot": null, "--now": null },
  switches: [],
  required: [],
  exclusive: [["--event-file", "--snapshot"]],
  lastWins: ["--event-file", "--snapshot", "--now"],
};
const LIFECYCLE_FIELDS: readonly string[] = ["state", "owner", "ref", "note"];
const IDENTITY_FIELDS: readonly string[] = ["item", "worker", "harness", "run_id", "kind"];
const ALLOWED_EVENT_KEYS = new Set([
  "item",
  "worker",
  "harness",
  "run_id",
  "kind",
  "state",
  "owner",
  "ref",
  "note",
  "event_id",
  "request_id",
]);
const ALLOWED_VERIFIED_KEYS = new Set(["state", "owner", "ref", "note", "event_id", "request_id"]);
const OPEN_STATES = new Set(["queued", "running", "waiting", "idle", "held", "quota"]);
const CLOSED_STATES = new Set([
  "closed",
  "complete",
  "completed",
  "done",
  "landed",
  "merged",
  "cancelled",
  "canceled",
  "aborted",
]);
const STALL_WAIT_KINDS = new Set(["command", "approval", "provider-reset"]);
const VALID_ROLES = new Set(["implementer", "reviewer", "orchestrator"]);

const UNMATCHED_WORKER =
  "action: match the recorded worker, harness and run; to bind a verified run use item PLAN ID --dispatch STEP --thread ID --thread-harness HARNESS --worker-run RUN";
const BAD_LIFECYCLE_EVENT =
  "action: give the verified lifecycle event its item, worker, harness, run_id and kind";
const BAD_IDS = "action: use verified item, worker, harness and run IDs";
const BAD_STATE_OWNER = "action: use a configured state and a valid Needs owner cell";
const BAD_EVENT_KIND =
  "action: give a terminal event its verified state or a milestone its event_id and fields or request_id";

type RawObject = Record<string, unknown>;
const isPlainObject = (v: unknown): v is RawObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmptyStr = (v: unknown): v is string => typeof v === "string" && m.pyStrip(v) !== "";
const hasKey = (o: RawObject, k: string): boolean => Object.hasOwn(o, k);

function readJsonFile(path: string, cwd: string): unknown {
  if (path === "-" || path.startsWith("~") || path.includes("\0"))
    deferNow("lifecycle input needs Python");
  const text = textOf(readBounded(fromCwd(cwd, path), MAX_BYTES), MAX_BYTES);
  if (text === undefined) deferNow("lifecycle input unreadable");
  try {
    return JSON.parse(text);
  } catch {
    return deferNow("lifecycle input invalid JSON");
  }
}

function validSnapshotThread(t: unknown): t is RawObject {
  if (!isPlainObject(t) || !nonEmptyStr(t.id) || !nonEmptyStr(t.ref) || !nonEmptyStr(t.state))
    return false;
  if (!OPEN_STATES.has(t.state) && !CLOSED_STATES.has(t.state)) return false;
  if (typeof t.role !== "string" || !VALID_ROLES.has(t.role)) return false;
  if (hasKey(t, "work_type") && (typeof t.work_type !== "string" || !WORK_TYPE.test(t.work_type)))
    return false;
  if (
    hasKey(t, "wait_kind") &&
    (typeof t.wait_kind !== "string" || !STALL_WAIT_KINDS.has(t.wait_kind))
  )
    return false;
  return ["notifies", "pending_work"].every((k) => !hasKey(t, k) || typeof t[k] === "boolean");
}

function readSnapshotEvents(raw: unknown): RawObject[] | CommandResult {
  if (
    !isPlainObject(raw) ||
    typeof raw.repo !== "string" ||
    raw.repo === "" ||
    raw.repo === "unknown" ||
    SUSPICIOUS_REPO.test(raw.repo) ||
    !Array.isArray(raw.threads)
  )
    return handled(1, ["action: repair invalid thread snapshot"]);
  const ids = new Set<string>();
  for (const thread of raw.threads) {
    if (!validSnapshotThread(thread) || ids.has(thread.id as string))
      return deferNow("invalid thread snapshot");
    ids.add(thread.id as string);
  }
  if (
    hasKey(raw, "owner_thread") &&
    (typeof raw.owner_thread !== "string" || !ids.has(raw.owner_thread))
  )
    return deferNow("invalid thread snapshot");
  if (hasKey(raw, "signals")) return deferNow("snapshot signals need Python");
  const events: RawObject[] = [];
  for (const thread of raw.threads as RawObject[]) {
    if (!hasKey(thread, "verified")) continue;
    const v = thread.verified;
    if (!isPlainObject(v) || Object.keys(v).some((k) => !ALLOWED_VERIFIED_KEYS.has(k)))
      return handled(1, ["action: give each verified snapshot row its observed lifecycle fields"]);
    events.push({
      ...v,
      item: thread.ref,
      worker: thread.id,
      harness: thread.harness,
      run_id: thread.run_id,
      kind: CLOSED_STATES.has(thread.state as string) ? "terminal" : "milestone",
    });
  }
  return events;
}

function validEventShape(
  raw: RawObject,
  kind: string | undefined,
  changes: readonly string[],
  eventId: string,
  requestId: string,
): boolean {
  if (raw.kind === "terminal")
    return (
      kind !== undefined &&
      changes.length === 1 &&
      changes[0] === "state" &&
      !hasKey(raw, "request_id") &&
      (!hasKey(raw, "event_id") || PLAIN_RUN_ID.test(eventId))
    );
  return (
    raw.kind === "milestone" &&
    kind !== "done" &&
    PLAIN_RUN_ID.test(eventId) &&
    (!hasKey(raw, "request_id") || LAUNCH_KEY.test(requestId)) &&
    (changes.length > 0 || requestId !== "")
  );
}

const hasValidStrings = (raw: RawObject): boolean =>
  IDENTITY_FIELDS.every((k) => hasKey(raw, k)) &&
  Object.keys(raw).every(
    (k) =>
      ALLOWED_EVENT_KEYS.has(k) &&
      typeof raw[k] === "string" &&
      (raw[k] === "" || m.pyPrintable(raw[k])),
  );

const validIds = (item: string, worker: string, harness: string, runId: string): boolean =>
  (harness !== "codex" || SESSION_ID.test(worker)) &&
  m.ITEM_ID.test(item) &&
  m.isThreadId(worker) &&
  THREAD_HARNESS.test(harness) &&
  runKey(runId) !== undefined;

function parseEvent(
  raw: unknown,
  folded: Readonly<Record<string, readonly string[]>>,
): LifecycleEvent | CommandResult {
  if (!isPlainObject(raw) || !hasValidStrings(raw)) return handled(1, [BAD_LIFECYCLE_EVENT]);
  const [item, worker, harness, runId] = [
    raw.item as string,
    raw.worker as string,
    raw.harness as string,
    raw.run_id as string,
  ];
  if (!validIds(item, worker, harness, runId)) return handled(1, [BAD_IDS]);
  const fields: Record<string, string> = {};
  const normalized: Record<string, string> = Object.fromEntries(
    Object.entries(raw).map(([k, v]) => [k, v as string]),
  );
  const changes = LIFECYCLE_FIELDS.filter((f) => hasKey(raw, f));
  for (const f of changes) {
    fields[f] = m.pyStrip(raw[f] as string);
    normalized[f] = fields[f];
  }
  const kind = fields.state !== undefined ? stateKind(fields.state, folded) : undefined;
  const badState = fields.state !== undefined && kind === undefined;
  const badOwner = fields.owner !== undefined && !OWNER_RE.test(fields.owner);
  if (badState || badOwner) return handled(1, [BAD_STATE_OWNER]);
  const eventId = typeof raw.event_id === "string" ? raw.event_id : "";
  const requestId = typeof raw.request_id === "string" ? raw.request_id : "";
  if (!validEventShape(raw, kind, changes, eventId, requestId)) return handled(1, [BAD_EVENT_KIND]);
  const eventKind = raw.kind === "terminal" ? "terminal" : "milestone";
  const key =
    eventKind === "terminal"
      ? transition("complete", item, worker, runId)
      : transition("milestone", item, worker, harness, runId, eventId);
  return {
    item,
    worker,
    harness,
    run_id: runId,
    kind: eventKind,
    event_id: eventId,
    request_id: requestId,
    state: fields.state,
    key,
    raw: normalized,
    fields,
  };
}

const isUnsettledRequest = (record: Receipt | undefined, rowId: string): boolean =>
  record !== undefined &&
  record.item === rowId &&
  record.thread === undefined &&
  record.retired === undefined;

const findBoundLaunch = (
  book: Record<string, Receipt>,
  rowId: string,
  worker: string,
): Receipt | undefined =>
  Object.entries(book)
    .reverse()
    .find(
      ([k, v]) =>
        k.startsWith("launch-") && v.item === rowId && v.thread === worker && v.run !== undefined,
    )?.[1];

function workerRequest(
  event: LifecycleEvent,
  rowId: string,
  threads: readonly string[],
  tags: ReadonlyMap<string, string>,
  book: Record<string, Receipt>,
): { ok: true; request: string | undefined } | { ok: false } {
  const request = event.request_id !== "" ? event.request_id : undefined;
  const record = request !== undefined ? book[request] : undefined;
  if (request !== undefined && isUnsettledRequest(record, rowId)) return { ok: true, request };
  const current = findBoundLaunch(book, rowId, event.worker);
  const matched =
    current !== undefined &&
    (request === undefined || record === current) &&
    threads.includes(event.worker) &&
    tags.get(event.worker) === event.harness &&
    current.harness === event.harness &&
    runKey(current.run) === runKey(event.run_id);
  return matched ? { ok: true, request: undefined } : { ok: false };
}

type ApplyState = {
  current: Plan;
  latestLines?: string[] | undefined;
  written: boolean;
  receiptDirty: boolean;
  retro?: string | undefined;
  reports: Map<string, boolean>;
  completed: Set<string>;
  conflicts: string[];
  conflictGates: Array<() => string[]>;
};

function stepTerminal(
  state: ApplyState,
  layout: NonNullable<ReturnType<typeof itemsLayout>>,
  extra: ReadonlyMap<string, number>,
  row: Parameters<typeof applyTerminal>[3],
  event: LifecycleEvent,
  env: PlansEnv,
  host: m.Host,
  now: m.Now,
  book: Record<string, Receipt>,
): CommandResult | undefined {
  const res = applyTerminal(state.current, layout, extra, row, event, book, host, now);
  if (res.refusal !== undefined) return handled(1, ["action: " + res.refusal]);
  state.receiptDirty ||= res.receiptDirty;
  if (res.lines !== undefined) {
    state.latestLines = res.lines;
    state.current = { ...state.current, ...scanPlanText(res.lines.join("")) };
    state.written = true;
    const becameDone =
      stateKind(event.state ?? "", host.folded) === "done" &&
      stateKind(row.state, host.folded) !== "done";
    if (becameDone && host.ledger)
      state.retro = m.retroAdvisor(env, host.defaultRepo, now.stamp)(state.current);
  }
  state.completed.add(event.item);
  state.reports.set(event.key, true);
  return undefined;
}

function stepEvent(
  state: ApplyState,
  event: LifecycleEvent,
  env: PlansEnv,
  host: m.Host,
  now: m.Now,
  book: Record<string, Receipt>,
  planPath: string,
): CommandResult | undefined {
  const layout = itemsLayout(state.current);
  if (layout === undefined || !layout.columns.has("id") || layout.rows.some((r) => !r.wide))
    deferNow("unsupported Items table");
  const extra = m.extraColumns(layout);
  const hit = m.findMatch(layout, event.item, undefined);
  if (hit === "ambiguous") return handled(1, ["action: use a unique item ID"]);
  if (hit === "missing") return handled(1, [m.missingItem(event.item, planPath, env.home)]);
  if (hit.row.id !== event.item || !hit.row.wide)
    return handled(1, ["action: apply lifecycle events using an existing item ID"]);
  const threads = m.afterIds(m.cellOf(hit.row, extra, "threads"));
  const tags = storedTags(m.cellOf(hit.row, extra, "thread_harnesses"), threads);
  const matched = workerRequest(event, hit.row.id, threads, tags, book);
  if (!matched.ok) return handled(1, [UNMATCHED_WORKER]);
  if (event.kind === "terminal")
    return stepTerminal(state, layout, extra, hit.row, event, env, host, now, book);
  const res = applyMilestone(
    state.current,
    layout,
    extra,
    hit.row,
    event,
    matched.request,
    book,
    host,
    now,
  );
  if (res.refusal !== undefined) return handled(1, ["action: " + res.refusal]);
  state.receiptDirty ||= res.receiptDirty;
  if (res.conflict !== undefined) {
    state.conflictGates.push(
      conflictGate(
        env,
        host.defaultRepo,
        state.current,
        event.item,
        event.key,
        event.raw,
        rowFields(hit.row, layout, extra),
        book[event.key],
        now.local,
      ),
    );
    state.conflicts.push(res.conflict);
    return undefined;
  }
  if (res.lines !== undefined) {
    state.latestLines = res.lines;
    state.current = { ...state.current, ...scanPlanText(res.lines.join("")) };
    state.written = true;
  }
  state.reports.set(event.key, res.report);
  return undefined;
}

function decide(
  plan: Plan,
  events: readonly LifecycleEvent[],
  env: PlansEnv,
  host: m.Host,
  now: m.Now,
): Edit {
  if (plan.span === undefined)
    return { result: handled(1, ["action: use a plan with a Current state section"]) };
  if (isClosed(plan)) return { result: handled(0, ["action: none; plan closed"]) };
  const book = receipts(plan.path);
  if (events.length === 0) return { result: handled(0, ["action: none"]) };
  const state: ApplyState = {
    current: plan,
    written: false,
    receiptDirty: false,
    reports: new Map(),
    completed: new Set(),
    conflicts: [],
    conflictGates: [],
  };
  for (const event of events) {
    const refusal = stepEvent(state, event, env, host, now, book, plan.path);
    if (refusal !== undefined) return { result: refusal };
  }
  const output = formatOutput(
    env,
    host,
    plan.path,
    state.current,
    book,
    state.reports,
    state.completed,
    state.conflicts,
    state.retro,
    state.written,
  );
  const result = handled(state.conflicts.length > 0 ? 1 : 0, output);
  const receiptFile = plan.path + ".dispatch.json";
  return {
    lines: state.latestLines,
    result,
    commit: (write) => {
      const res = write();
      if (res.status !== "handled" || (res.exitCode !== 0 && state.conflicts.length === 0))
        return res;
      if (state.receiptDirty && !writeAtomic(receiptFile, dump(book)))
        return handled(1, [
          "action: use a readable plan file and grant write access for item updates",
        ]);
      const notes = runConflictGates(state.conflictGates);
      return notes.length === 0 ? res : handled(res.exitCode, [...notes, ...output]);
    },
  };
}

/**
 * `orch.py item lifecycle <plan> (--snapshot JSON | --event-file JSON)`: validates inputs,
 * checks Codex session UUIDs, and applies verified milestone/terminal lifecycle events natively
 * with exact receipt, gate-hold, and plan parity.
 */
export function runLifecycle(name: string, rest: readonly string[], env: PlansEnv): CommandResult {
  const rules = m.argumentRules(env);
  rules.token(name);
  for (const token of rest) rules.token(token);
  const flags = parseFlagsWith(rules, SPEC, rest);
  const eventFile = flags.get("--event-file");
  const snapshotFile = flags.get("--snapshot");
  if ((typeof eventFile === "string") === (typeof snapshotFile === "string"))
    return deferNow("item mode");
  const now = m.parseNow(flags.get("--now"), env);
  const host = m.itemHost(env);
  const raw = readJsonFile(
    typeof eventFile === "string" ? eventFile : (snapshotFile as string),
    env.cwd,
  );
  const rawEvents = typeof eventFile === "string" ? [raw] : readSnapshotEvents(raw);
  if (!Array.isArray(rawEvents)) return rawEvents;
  const events: LifecycleEvent[] = [];
  for (const entry of rawEvents) {
    const parsed = parseEvent(entry, host.folded);
    if ("status" in parsed) return parsed;
    events.push(parsed);
  }
  const path = locateNamed(env, name);
  if (path === undefined) {
    if (!plainName(name)) deferNow("item mode");
    return handled(1, ["action: use a readable plan file and grant write access for item updates"]);
  }
  try {
    return editPlan(env, path, (plan) => decide(plan, events, env, host, now));
  } catch (error) {
    if (error instanceof Unsupported) deferNow("unsupported Items table");
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM")
      deferNow("plan unreadable for a reason other than absence");
    throw error;
  }
}
