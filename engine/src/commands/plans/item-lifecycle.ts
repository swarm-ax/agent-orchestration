import { fromCwd, readBounded, textOf } from "../ops/files.ts";
import { parseFlagsWith, type Spec } from "../shared/argv.ts";
import { expandUser } from "../shared/paths.ts";
import { deferNow, finish, handled, type CommandResult } from "../shared/result.ts";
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
import { itemTarget, storedTags } from "./item-threads.ts";
import {
  applyTerminal,
  decideMilestone,
  formatTerminalOutput,
  ownerAction,
  receipts,
  requireCleanGateIndex,
  save,
  transition,
  type Receipt,
} from "./lifecycle-terminal.ts";
import {
  editPlan,
  locateItem,
  unreadableItem,
  saveEdit,
  scanPlanText,
  viewPlan,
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
const CODEX_UUID_PARTS = [8, 4, 4, 4, 12] as const;
const isHexLower = (part: string): boolean => {
  for (let i = 0; i < part.length; i++) {
    const ch = part[i] ?? "";
    if (!((ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "f"))) return false;
  }
  return true;
};
const isCodexUuid = (value: string): boolean => {
  const parts = value.split("-");
  return (
    parts.length === CODEX_UUID_PARTS.length &&
    CODEX_UUID_PARTS.every((len, idx) => {
      const part = parts[idx] ?? "";
      return part.length === len && isHexLower(part);
    })
  );
};

type LifecycleEvent = {
  item: string;
  worker: string;
  harness: string;
  run_id: string;
  kind: "terminal" | "milestone";
  state?: string | undefined;
  event_id: string;
  request_id: string;
  key: string;
  raw: Record<string, string>;
  fields: Record<string, string>;
};

const isPlainObject = (v: unknown): v is RawObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmptyStr = (v: unknown): v is string => typeof v === "string" && m.pyStrip(v) !== "";
const hasKey = (o: RawObject, k: string): boolean => Object.hasOwn(o, k);

function readJsonFile(raw: string, env: PlansEnv): unknown {
  const path = expandUser(raw, env.env.HOME);
  if (path === undefined || path === "-") deferNow("lifecycle input needs Python");
  const read = readBounded(fromCwd(env.cwd, path), MAX_BYTES);
  if (typeof read !== "string" && read.length > MAX_BYTES)
    return deferNow("lifecycle input unreadable");
  const text = textOf(read, MAX_BYTES);
  if (text === undefined)
    return finish(
      handled(1, [
        "error: lifecycle input is not readable",
        "action: use a readable plan file and grant write access for item updates",
      ]),
    );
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

const SIGNAL_NAME = m.pythonRegex(String.raw`^[\w.-]+\Z`);
const badSnapshot = (): CommandResult =>
  handled(1, ["error: invalid thread snapshot", "action: repair invalid thread snapshot"]);

function snapshotRowsValid(raw: RawObject, threads: readonly unknown[]): boolean {
  const ids = new Set<string>();
  for (const thread of threads) {
    if (!validSnapshotThread(thread) || ids.has(thread.id as string)) return false;
    ids.add(thread.id as string);
  }
  if (
    hasKey(raw, "owner_thread") &&
    (typeof raw.owner_thread !== "string" || !ids.has(raw.owner_thread))
  )
    return false;
  if (
    hasKey(raw, "signals") &&
    (!Array.isArray(raw.signals) ||
      !raw.signals.every((name) => typeof name === "string" && SIGNAL_NAME.test(name)))
  )
    return false;
  return true;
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
  if (!snapshotRowsValid(raw, raw.threads)) return badSnapshot();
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
  (harness !== "codex" || isCodexUuid(worker)) &&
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
  const changes = LIFECYCLE_FIELDS.filter((f) => hasKey(raw, f));
  const fields: Record<string, string> = {};
  const normalized = { ...(raw as Record<string, string>) };
  for (const f of changes) {
    const val = m.pyStrip(raw[f] as string);
    fields[f] = val;
    normalized[f] = val;
  }
  const state = fields.state;
  const owner = fields.owner;
  const kind = state !== undefined ? stateKind(state, folded) : undefined;
  if ((state !== undefined && kind === undefined) || (owner !== undefined && !OWNER_RE.test(owner)))
    return handled(1, [BAD_STATE_OWNER]);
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
    state,
    event_id: eventId,
    request_id: requestId,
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
  const entries = Object.entries(book);
  let current: Receipt | undefined;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (
      entry !== undefined &&
      entry[0].startsWith("launch-") &&
      entry[1].item === rowId &&
      entry[1].thread === event.worker &&
      entry[1].run !== undefined
    ) {
      current = entry[1];
      break;
    }
  }
  const ok =
    current !== undefined &&
    (request === undefined || record === current) &&
    threads.includes(event.worker) &&
    tags.get(event.worker) === event.harness &&
    current.harness === event.harness &&
    runKey(current.run) === runKey(event.run_id);
  return ok ? { ok: true, request: undefined } : { ok: false };
}

type WriteStep = {
  before?: string | undefined;
  lines?: string[] | undefined;
  after: string[];
};

type DecideState = {
  current: Plan;
  written: boolean;
  steps: WriteStep[];
  retro?: string | undefined;
  completed: Set<string>;
  reports: string[];
};

function matchEventRow(
  plan: Plan,
  event: LifecycleEvent,
  env: PlansEnv,
  book: Record<string, Receipt>,
  planPath: string,
) {
  const layout = itemsLayout(plan);
  if (layout === undefined || !layout.columns.has("id") || layout.rows.some((r) => !r.wide))
    deferNow("unsupported Items table");
  const extra = m.extraColumns(layout);
  const hit = m.findMatch(layout, event.item, undefined);
  if (hit === "ambiguous") return { refusal: handled(1, ["action: use a unique item ID"]) };
  if (hit === "missing")
    return { refusal: handled(1, [m.missingItem(event.item, planPath, env.home)]) };
  if (hit.row.id !== event.item || !hit.row.wide)
    return { refusal: handled(1, ["action: apply lifecycle events using an existing item ID"]) };
  const threads = m.afterIds(m.cellOf(hit.row, extra, "threads"));
  const tags = storedTags(m.cellOf(hit.row, extra, "thread_harnesses"), threads);
  const matched = workerRequest(event, hit.row.id, threads, tags, book);
  if (!matched.ok) return { refusal: handled(1, [UNMATCHED_WORKER]) };
  return { layout, extra, row: hit.row, threads, tags, request: matched.request };
}

function stepTerminal(
  state: DecideState,
  event: LifecycleEvent,
  env: PlansEnv,
  host: m.Host,
  stamp: string,
  book: Record<string, Receipt>,
  planPath: string,
): CommandResult | undefined {
  const matched = matchEventRow(state.current, event, env, book, planPath);
  if ("refusal" in matched) return matched.refusal;
  if (event.kind !== "terminal") deferNow("lifecycle multi-event milestone needs Python");
  const { layout, extra, row } = matched;
  const res = applyTerminal(state.current, layout, extra, row, event, book, host, stamp);
  if (res.refusal !== undefined) return handled(1, ["action: " + res.refusal]);
  if (res.before !== undefined || res.lines !== undefined || res.after.length > 0)
    state.steps.push({ before: res.before, lines: res.lines, after: res.after });
  if (res.lines !== undefined) {
    state.current = { ...state.current, ...scanPlanText(res.lines.join("")) };
    state.written = true;
    const becameDone =
      stateKind(event.state ?? "", host.folded) === "done" &&
      stateKind(row.state, host.folded) !== "done";
    if (becameDone && host.ledger)
      state.retro = m.retroAdvisor(env, host.defaultRepo, stamp)(state.current);
  }
  state.completed.add(event.item);
  state.reports.push(event.key);
  return undefined;
}

function commitSteps(
  env: PlansEnv,
  planPath: string,
  steps: readonly WriteStep[],
  output: string[],
  write: () => CommandResult,
): CommandResult {
  const receiptPath = planPath + ".dispatch.json";
  if (steps.length <= 1) {
    const only = steps[0];
    return save(receiptPath, only?.before, only?.after ?? [], write);
  }
  for (const step of steps) {
    const stepWrite =
      step.lines === undefined
        ? () => handled(0, [])
        : () =>
            saveEdit(viewPlan(planPath, env.env), { lines: step.lines, result: handled(0, []) });
    const res = save(receiptPath, step.before, step.after, stepWrite);
    if (res.status !== "handled" || res.exitCode !== 0) return res;
  }
  return handled(0, output);
}

function decide(
  plan: Plan,
  events: readonly LifecycleEvent[],
  env: PlansEnv,
  host: ReturnType<typeof m.itemHost>,
  now: m.Now,
): Edit {
  if (plan.span === undefined)
    return { result: handled(1, ["action: use a plan with a Current state section"]) };
  if (isClosed(plan)) return { result: handled(0, ["action: none; plan closed"]) };
  const book = receipts(plan.path);
  if (events.length === 0) return { result: handled(0, ["action: none"]) };
  const only = events.length === 1 ? events[0] : undefined;
  if (only !== undefined && only.kind === "milestone") {
    const matched = matchEventRow(plan, only, env, book, plan.path);
    if ("refusal" in matched) return { result: matched.refusal };
    return decideMilestone(plan, matched, only, book, env, host, now, {
      ownerAction,
      requireCleanGateIndex,
    });
  }
  const state: DecideState = {
    current: plan,
    written: false,
    steps: [],
    completed: new Set(),
    reports: [],
  };
  for (const event of events) {
    const refusal = stepTerminal(state, event, env, host, now.stamp, book, plan.path);
    if (refusal !== undefined) {
      if (state.steps.length > 0) deferNow("lifecycle multi-event partial write needs Python");
      return { result: refusal };
    }
  }
  const output = formatTerminalOutput(
    env,
    host,
    plan.path,
    state.current,
    book,
    state.completed,
    state.reports,
    state.retro,
    state.written,
    itemTarget,
  );
  if (output === undefined) deferNow("unsupported Items table");
  requireCleanGateIndex(host.gateLedger);
  return {
    lines: state.steps.length === 1 ? state.steps[0]?.lines : undefined,
    result: handled(0, output),
    commit: (write) => commitSteps(env, plan.path, state.steps, output, write),
  };
}

/**
 * `orch.py item lifecycle <plan> (--snapshot JSON | --event-file JSON)`: validates inputs and
 * emits exact refusals or `action: none` for empty verified snapshots. Applying a matched event
 * defers to Python with zero writes.
 */
export function runLifecycle(name: string, rest: readonly string[], env: PlansEnv): CommandResult {
  const rules = m.argumentRules(env);
  rules.token(name);
  for (const token of rest) rules.token(token);
  const flags = parseFlagsWith(rules, SPEC, rest);
  const eventFile = flags.get("--event-file");
  const snapshotFile = flags.get("--snapshot");
  if ((typeof eventFile === "string") === (typeof snapshotFile === "string"))
    return handled(1, [
      "error: missing lifecycle input",
      "action: pass --event-file or --snapshot; see item --help",
    ]);
  const now = m.parseNow(flags.get("--now"), env);
  const host = m.itemHost(env);
  const raw = readJsonFile(
    typeof eventFile === "string" ? eventFile : (snapshotFile as string),
    env,
  );
  const rawEvents = typeof eventFile === "string" ? [raw] : readSnapshotEvents(raw);
  if (!Array.isArray(rawEvents)) return rawEvents;
  const events: LifecycleEvent[] = [];
  for (const entry of rawEvents) {
    const parsed = parseEvent(entry, host.folded);
    if ("status" in parsed) return parsed;
    events.push(parsed);
  }
  const path = locateItem(env, name);
  if (path === undefined) return unreadableItem();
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
