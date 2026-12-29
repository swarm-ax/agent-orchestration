import { pythonRegex } from "../../parity/regex.ts";
import { writeAtomic } from "../board/snapshot.ts";
import { runKey } from "../shared/run-id.ts";
import { dump, receipts, transition, type Book, type Receipt } from "./completion-receipts.ts";
import { OWNER_RE } from "./dispatch-selection.ts";
import * as m from "./item-meta.ts";
import { storedTags, threadsCell } from "./item-threads.ts";
import { conflictGate, formatLifecycleOutput, runConflictGates } from "./lifecycle-gate.ts";
import type { Plan, PlansEnv } from "./plan-file.ts";
import { itemsLayout, render, stateKind, type Layout, type Row } from "./table.ts";

export { conflictGate, receipts, runConflictGates, storedTags, transition };
export { dump, writeAtomic };
export const SESSION_ID: RegExp = pythonRegex(
  String.raw`^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\Z`,
);
export type { Book, Receipt };

export type LifecycleEvent = {
  item: string;
  worker: string;
  harness: string;
  run_id: string;
  kind: "terminal" | "milestone";
  event_id: string;
  request_id: string;
  state?: string | undefined;
  key: string;
  raw: Record<string, string>;
  fields: Record<string, string>;
};

const SPACES = pythonRegex(String.raw`\s+`, "g");

const sameDict = (a: Record<string, string>, b: Record<string, string>): boolean => {
  const ak = Object.keys(a);
  return (
    ak.length === Object.keys(b).length && ak.every((k) => Object.hasOwn(b, k) && a[k] === b[k])
  );
};

const dumpTags = (tags: ReadonlyMap<string, string>): string =>
  tags.size === 0
    ? ""
    : `{${[...tags].map(([id, tag]) => `${JSON.stringify(id)}: ${JSON.stringify(tag)}`).join(", ")}}`;

const relayState = (state: string, blocked: boolean): string =>
  (blocked ? state : (state.split(":", 1)[0] ?? state))
    .toLowerCase()
    .trim()
    .replaceAll(SPACES, " ");

export function rowFields(
  row: Row,
  layout: Layout,
  extra: ReadonlyMap<string, number>,
): Record<string, string> {
  const threads = m.afterIds(m.cellOf(row, extra, "threads"));
  const tags = storedTags(m.cellOf(row, extra, "thread_harnesses"), threads);
  return {
    state: row.state,
    owner: row.owner,
    ref: m.cellOf(row, layout.columns, "ref"),
    note: row.note,
    threads: threads.join(", "),
    thread_harnesses: dumpTags(tags),
  };
}

function recordDispatchWorker(
  book: Book,
  key: string,
  worker: string,
  harness: string,
  run: string,
): void {
  const existing = book[key];
  if (existing === undefined) return;
  delete book[key];
  book[key] = { ...existing, thread: worker, ...(run !== "" ? { harness, run } : {}) };
}

function dispatchAssignment(
  row: Row,
  extra: ReadonlyMap<string, number>,
  rec: Receipt | undefined,
  event: LifecycleEvent,
  oldKind: string | undefined,
  host: m.Host,
): Record<string, string> {
  const existingThreads = m.afterIds(m.cellOf(row, extra, "threads"));
  const nextThreads = [...new Set([...existingThreads, event.worker])];
  const oldTags = storedTags(m.cellOf(row, extra, "thread_harnesses"), existingThreads);
  const tags = new Map<string, string>();
  for (const id of nextThreads) {
    const tag = oldTags.get(id);
    if (tag !== undefined) tags.set(id, tag);
  }
  tags.set(event.worker, event.harness);
  const assigned: Record<string, string> = { threads: threadsCell(nextThreads) };
  if (dumpTags(tags) !== dumpTags(oldTags)) assigned.thread_harnesses = dumpTags(tags);
  const needs =
    oldKind === "blocked" ||
    oldKind === "needs-owner" ||
    OWNER_RE.exec(row.owner)?.[1] === undefined;
  const canStart =
    rec !== undefined &&
    row.state === rec.state &&
    !needs &&
    rec.retired === undefined &&
    oldKind !== "done" &&
    !existingThreads.includes(event.worker);
  if (canStart)
    assigned.state = event.fields.state ?? host.prefixes["in-progress"]?.[0] ?? "in progress";
  return assigned;
}

function prepareMilestoneRecord(
  row: Row,
  extra: ReadonlyMap<string, number>,
  current: Record<string, string>,
  event: LifecycleEvent,
  request: string | undefined,
  book: Book,
  host: m.Host,
): { record?: Receipt; refusal?: string; dirty: boolean } {
  const oldKind = stateKind(row.state, host.folded);
  if (oldKind === "done" && (event.fields.state ?? row.state) !== row.state)
    return { refusal: "reopen the item before applying a new milestone state", dirty: false };
  const changes =
    request === undefined
      ? { ...event.fields }
      : { ...dispatchAssignment(row, extra, book[request], event, oldKind, host), ...event.fields };
  const newState = changes.state ?? row.state;
  const newKind = stateKind(newState, host.folded);
  const report =
    relayState(newState, newKind === "blocked") !== relayState(row.state, oldKind === "blocked") ||
    newKind !== oldKind ||
    (changes.owner ?? row.owner) !== row.owner;
  const record: Receipt = {
    item: row.id,
    thread: event.worker,
    step: event.event_id,
    state: row.state,
    harness: undefined,
    repo: undefined,
    run: undefined,
    target: undefined,
    event: event.raw,
    before: current,
    changes,
    report,
    applied: undefined,
    retired: undefined,
  };
  book[event.key] = record;
  return { record, dirty: true };
}

function computeDelta(
  planned: Record<string, string>,
  current: Record<string, string>,
  before: Record<string, string> | undefined,
): { delta: Map<string, string>; conflicts: string[] } {
  const delta = new Map<string, string>();
  const conflicts: string[] = [];
  for (const [field, target] of Object.entries(planned)) {
    if (current[field] === target) continue;
    if (current[field] !== before?.[field]) conflicts.push(field);
    else delta.set(field, target);
  }
  return { delta, conflicts };
}

export function applyMilestone(
  plan: Plan,
  layout: Layout,
  extra: ReadonlyMap<string, number>,
  row: Row,
  event: LifecycleEvent,
  request: string | undefined,
  book: Book,
  host: m.Host,
  now: m.Now,
): {
  report: boolean;
  conflict?: string | undefined;
  refusal?: string | undefined;
  lines?: string[] | undefined;
  receiptDirty: boolean;
} {
  const current = rowFields(row, layout, extra);
  const existing = book[event.key];
  let record: Receipt;
  let receiptDirty = false;
  if (existing !== undefined) {
    if (!sameDict(existing.event ?? {}, event.raw))
      return {
        report: false,
        refusal: "reuse the fields already recorded for this milestone",
        receiptDirty: false,
      };
    if (existing.applied === true) return { report: existing.report === true, receiptDirty: false };
    record = existing;
  } else {
    const made = prepareMilestoneRecord(row, extra, current, event, request, book, host);
    if (made.record === undefined)
      return { report: false, refusal: made.refusal, receiptDirty: false };
    record = made.record;
    receiptDirty = made.dirty;
  }
  const { delta, conflicts } = computeDelta(record.changes ?? {}, current, record.before);
  if (conflicts.length > 0)
    return {
      report: false,
      conflict: `reconcile milestone on ${row.id} (changed fields: ${conflicts.join(", ")}); keep the current fields until the conflict is resolved`,
      receiptDirty,
    };
  let lines: string[] | undefined;
  if (delta.size > 0) {
    const nextOwner = delta.get("owner");
    if (
      nextOwner !== undefined &&
      nextOwner.startsWith("yes:") &&
      (row.owner !== nextOwner || m.cellOf(row, extra, "asked_at") === "")
    ) {
      delta.set("asked_at", now.local);
      delta.set("rejected_decisions", "");
    }
    const addColumns = [...delta.keys()].filter((k) => !layout.columns.has(k) && !extra.has(k));
    lines = render(plan, layout, new Map([[row, delta]]), now.stamp, undefined, {
      extra,
      addColumns,
      folded: host.folded,
      unblocks: host.unblocks,
    });
  }
  if (request !== undefined)
    recordDispatchWorker(book, request, event.worker, event.harness, event.run_id);
  record.applied = true;
  return { report: record.report === true, lines, receiptDirty: true };
}

function retireOpenDispatches(book: Book, itemId: string): boolean {
  let dirty = false;
  for (const r of Object.values(book)) {
    if (r.item === itemId && r.thread === undefined && r.retired === undefined) {
      r.retired = "item closed";
      dirty = true;
    }
  }
  return dirty;
}

export function applyTerminal(
  plan: Plan,
  layout: Layout,
  extra: ReadonlyMap<string, number>,
  row: Row,
  event: LifecycleEvent,
  book: Book,
  host: m.Host,
  now: m.Now,
): { lines?: string[] | undefined; receiptDirty: boolean; refusal?: string | undefined } {
  const target = event.state ?? "";
  const binding = Object.entries(book)
    .reverse()
    .find(
      ([k, v]) =>
        k.startsWith("launch-") &&
        v.item === row.id &&
        v.thread === event.worker &&
        v.run !== undefined,
    );
  if (binding && runKey(binding[1].run) !== runKey(event.run_id))
    return { receiptDirty: false, refusal: "use the run ID recorded by item --dispatch" };
  let record = book[event.key];
  if (record !== undefined && record.target !== target)
    return { receiptDirty: false, refusal: "reuse the state already recorded for this completion" };
  let receiptDirty = false;
  if (record === undefined) {
    if (!m.afterIds(m.cellOf(row, extra, "threads")).includes(event.worker))
      return { receiptDirty: false, refusal: "use a child assigned to this item" };
    record = {
      item: row.id,
      thread: event.worker,
      step: event.run_id,
      state: row.state,
      harness: undefined,
      repo: undefined,
      run: undefined,
      target,
      event: undefined,
      before: undefined,
      changes: undefined,
      report: undefined,
      applied: undefined,
      retired: undefined,
    };
    book[event.key] = record;
    receiptDirty = true;
  }
  const done = (s: string) => stateKind(s, host.folded) === "done";
  const changes =
    record.applied !== true &&
    record.state === row.state &&
    row.state !== target &&
    !done(row.state);
  const lines = changes
    ? render(plan, layout, new Map([[row, new Map([["state", target]])]]), now.stamp, undefined, {
        extra,
        folded: host.folded,
        unblocks: host.unblocks,
      })
    : undefined;
  if (record.applied !== true) {
    record.applied = true;
    receiptDirty = true;
  }
  if (done(changes ? target : row.state) && retireOpenDispatches(book, row.id)) receiptDirty = true;
  return { lines, receiptDirty };
}

export function formatOutput(
  env: PlansEnv,
  host: m.Host,
  planPath: string,
  current: Plan,
  book: Book,
  reports: ReadonlyMap<string, boolean>,
  completed: ReadonlySet<string>,
  conflicts: readonly string[],
  retro: string | undefined,
  written: boolean,
): string[] {
  return formatLifecycleOutput(
    env,
    { host, findPlanOwner: m.findPlanOwner, shown: m.shown, getLayout: itemsLayout },
    planPath,
    current,
    book,
    reports,
    completed,
    conflicts,
    retro,
    written,
  );
}
