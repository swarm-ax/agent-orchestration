import { pythonRegex } from "../../parity/regex.ts";
import { handled } from "../shared/result.ts";
import { dump, save, type Book, type Receipt } from "./completion-receipts.ts";
import { OWNER_RE } from "./dispatch-selection.ts";
import * as m from "./item-meta.ts";
import { storedTags, threadsCell } from "./item-threads.ts";
import {
  prepareConflictGate,
  progressAlways,
  runConflictGate,
} from "./lifecycle-milestone-gate.ts";
import type { Edit, Plan, PlansEnv } from "./plan-file.ts";
import { render, stateKind, type Layout, type Row } from "./table.ts";

export type MilestoneEvent = {
  item: string;
  worker: string;
  harness: string;
  run_id: string;
  event_id: string;
  key: string;
  raw: Record<string, string>;
  fields: Record<string, string>;
};

const SPACES = pythonRegex(String.raw`\s+`, "g");
const sameDict = (a: Record<string, string>, b: Record<string, string>): boolean => {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && a[k] === b[k])
  );
};
const dumpTags = (tags: ReadonlyMap<string, string>): string => {
  const pairs: string[] = [];
  tags.forEach((tag, id) => pairs.push(`${JSON.stringify(id)}: ${JSON.stringify(tag)}`));
  return pairs.length === 0 ? "" : `{${pairs.join(", ")}}`;
};
const relayState = (state: string, blocked: boolean): string =>
  (blocked ? state : (state.split(":", 1)[0] ?? state))
    .toLowerCase()
    .trim()
    .replaceAll(SPACES, " ");

function rowFields(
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
  event: MilestoneEvent,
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

function makeRecord(
  row: Row,
  extra: ReadonlyMap<string, number>,
  current: Record<string, string>,
  event: MilestoneEvent,
  request: string | undefined,
  book: Book,
  host: m.Host,
  alwaysReport: boolean,
): { record?: Receipt; refusal?: string } {
  const oldKind = stateKind(row.state, host.folded);
  if (oldKind === "done" && (event.fields.state ?? row.state) !== row.state)
    return { refusal: "reopen the item before applying a new milestone state" };
  const changes =
    request === undefined
      ? { ...event.fields }
      : { ...dispatchAssignment(row, extra, book[request], event, oldKind, host), ...event.fields };
  const newState = changes.state ?? row.state;
  const newKind = stateKind(newState, host.folded);
  const report =
    alwaysReport ||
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
  return { record };
}

export function decideMilestone(
  plan: Plan,
  layout: Layout,
  extra: ReadonlyMap<string, number>,
  row: Row,
  event: MilestoneEvent,
  request: string | undefined,
  book: Book,
  env: PlansEnv,
  host: m.Host & { gateLedger: string | undefined },
  now: m.Now,
  ownerAction: (p: Plan, e: PlansEnv, written: boolean, decision: string) => string,
  requireCleanGateIndex: (gateLedger: string | undefined) => void,
): Edit {
  const current = rowFields(row, layout, extra);
  const prior = book[event.key];
  let record: Receipt;
  let before: string | undefined;
  if (prior !== undefined) {
    if (!sameDict(prior.event ?? {}, event.raw))
      return {
        result: handled(1, ["action: reuse the fields already recorded for this milestone"]),
      };
    record = prior;
  } else {
    const made = makeRecord(
      row,
      extra,
      current,
      event,
      request,
      book,
      host,
      progressAlways(env, host.assets),
    );
    if (made.record === undefined) return { result: handled(1, ["action: " + made.refusal]) };
    record = made.record;
    before = dump(book);
  }
  const receiptPath = plan.path + ".dispatch.json";
  if (record.applied === true) {
    requireCleanGateIndex(host.gateLedger);
    const out = [
      `event: ${event.key}`,
      ...(record.report === true
        ? [`report: orch.py report --event ${event.key} --kind update`]
        : []),
      "action: " + (record.report === true ? "run the listed report commands" : "silent"),
    ];
    return { result: handled(0, out) };
  }
  const { delta, conflicts } = computeDelta(record.changes ?? {}, current, record.before);
  if (conflicts.length > 0) {
    const hold = prepareConflictGate(
      env,
      plan,
      host.defaultRepo,
      event.item,
      event.key,
      event.raw,
      current,
      prior,
      now.local,
    );
    const lines = [
      `conflict: reconcile milestone on ${row.id} (changed fields: ${conflicts.join(", ")}); keep the current fields until the conflict is resolved`,
      "action: reconcile the listed milestone conflicts and replay those events",
    ];
    return {
      result: handled(1, lines),
      commit: () => {
        const pre = save(receiptPath, before, [], () => handled(0, []));
        if (pre.status !== "handled" || pre.exitCode !== 0) return pre;
        return handled(1, [...runConflictGate(hold), ...lines]);
      },
    };
  }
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
  const after = [dump(book)];
  requireCleanGateIndex(host.gateLedger);
  const report = record.report === true;
  const output = [
    `event: ${event.key}`,
    ...(report ? [`report: orch.py report --event ${event.key} --kind update`] : []),
    "action: " +
      ownerAction(
        plan,
        env,
        lines !== undefined,
        report ? "run the listed report commands" : "silent",
      ),
  ];
  return {
    lines,
    result: handled(0, output),
    commit: (write) => save(receiptPath, before, after, write),
  };
}
