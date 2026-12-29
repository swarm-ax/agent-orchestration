import { writeAtomic } from "../board/snapshot.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { dump, type Book, type Receipt } from "./completion-receipts.ts";
import { bindSelection } from "./dispatch-bind.ts";
import {
  OWNER_RE,
  sameRun,
  type Edit,
  type PreparedSelection,
  type Target,
} from "./dispatch-context.ts";
import { GATE_RECORD_WARNING, outcome, preparePassGate } from "./dispatch-gate.ts";
import { dispatchVerifyOff } from "./dispatch-selection-deps.ts";
import * as m from "./item-meta.ts";
import { storedTags, threadsCell } from "./item-threads.ts";
import { render, stateKind } from "./table.ts";

const PLAN_WRITE_ERROR = handled(1, [
  "action: use a readable plan file and grant write access for item updates",
]);

function updatedBook(t: Target, key: string): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(t.book)) {
    if (k !== key) next[k] = v;
  }
  const prior = t.book[key] as Receipt;
  const record: Record<string, unknown> = { ...prior, thread: t.worker };
  if (t.run !== undefined && t.run !== "") {
    record.harness = t.harness;
    record.run = t.run;
  }
  next[key] = record;
  return next;
}

function updateHarnessTag(
  row: Target["row"],
  extra: ReadonlyMap<string, number>,
  existing: readonly string[],
  nextThreads: readonly string[],
  worker: string,
  harness: string | undefined,
): string | undefined {
  const old = storedTags(m.cellOf(row, extra, "thread_harnesses"), existing);
  const tags = new Map<string, string>();
  for (const id of nextThreads) {
    const tag = old.get(id);
    if (tag !== undefined) tags.set(id, tag);
  }
  if (harness !== undefined) tags.set(worker, harness);
  const sameTags =
    tags.size === old.size && nextThreads.every((id) => tags.get(id) === old.get(id));
  if (sameTags) return undefined;
  const parts: string[] = [];
  for (const id of nextThreads) {
    const tag = tags.get(id);
    if (tag !== undefined) parts.push(`${JSON.stringify(id)}: ${JSON.stringify(tag)}`);
  }
  return parts.length === 0 ? "" : `{${parts.join(", ")}}`;
}

function buildUpdate(
  t: Target,
  saved: Receipt,
  worker: string,
): { lines: string[] | undefined; willWritePlan: boolean } {
  const { plan, layout, row, host, stamp } = t;
  const extra = m.extraColumns(layout);
  const existing = m.afterIds(m.cellOf(row, extra, "threads"));
  const nextThreads = [...new Set([...existing, worker])];
  const changes = new Map<string, string>();
  changes.set("threads", threadsCell(nextThreads));
  const tagCell = updateHarnessTag(row, extra, existing, nextThreads, worker, t.harness);
  if (tagCell !== undefined) changes.set("thread_harnesses", tagCell);
  const willWritePlan = !existing.includes(worker) || tagCell !== undefined;
  if (!willWritePlan) return { lines: undefined, willWritePlan: false };
  const needs =
    ["blocked", "needs-owner"].includes(stateKind(row.state, host.folded) ?? "") ||
    OWNER_RE.exec(row.owner)?.[1] === undefined;
  if (
    row.state === saved.state &&
    !needs &&
    saved.retired === undefined &&
    stateKind(row.state, host.folded) !== "done" &&
    !existing.includes(worker)
  ) {
    const fallback = host.prefixes["in-progress"]?.[0] ?? "in progress";
    changes.set("state", t.stateOverride ?? fallback);
  }
  const addColumns = [...changes.keys()].filter((k) => !layout.columns.has(k) && !extra.has(k));
  const lines = render(plan, layout, new Map([[row, changes]]), stamp ?? t.now, undefined, {
    extra,
    addColumns,
    folded: host.folded,
    unblocks: host.unblocks,
  });
  return { lines, willWritePlan: true };
}

function finishResult(
  sel: PreparedSelection | undefined,
  verifyOff: boolean,
  decision: string,
  gateNotes: readonly string[],
  checkNotes: readonly string[],
  checkOk: boolean,
): CommandResult {
  if (sel !== undefined) {
    const line = "dispatch-check: ok";
    const action = checkOk
      ? decision + " and verified"
      : "restore ledger access and rerun the same check";
    return handled(checkOk ? 0 : 1, [...gateNotes, line, ...checkNotes, "action: " + action]);
  }
  const prefix = verifyOff ? [] : ["dispatch-check: unverified (selection missing)"];
  return handled(0, [...gateNotes, ...prefix, ...checkNotes, "action: " + decision]);
}

function checkExisting(t: Target, saved: Receipt, worker: string): Edit | "replay" | "update" {
  if (saved.thread === undefined) return "update";
  if (worker !== saved.thread)
    return outcome(t, [], "use the child ID already recorded for this dispatch", "dispatch-guard");
  if (t.run !== undefined && t.run !== "" && saved.run !== undefined && !sameRun(saved.run, t.run))
    return outcome(t, [], "use the run ID already recorded for this dispatch", "dispatch-guard");
  if (
    t.run !== undefined &&
    t.run !== "" &&
    saved.harness !== undefined &&
    saved.harness !== t.harness
  )
    return outcome(t, [], "use the harness already recorded for this dispatch", "dispatch-guard");
  const extra = m.extraColumns(t.layout);
  const existing = m.afterIds(m.cellOf(t.row, extra, "threads"));
  const oldTags = storedTags(m.cellOf(t.row, extra, "thread_harnesses"), existing);
  const registerRun = t.run !== undefined && t.run !== "" && saved.run === undefined;
  if (!registerRun && (t.harness === undefined || oldTags.get(worker) === t.harness))
    return "replay";
  if (!existing.includes(worker))
    return outcome(t, [], "the recorded dispatch is no longer assigned", "dispatch-guard");
  return "update";
}

function runPassGate(recordGate: (() => string[]) | undefined): string[] {
  if (recordGate === undefined) return [];
  try {
    return recordGate();
  } catch {
    return [GATE_RECORD_WARNING];
  }
}

export function recordPrepared(t: Target, key: string, saved: Book[string] | undefined): Edit {
  if (saved === undefined)
    return outcome(
      t,
      [],
      "prepare the dispatch with item --dispatch before recording a child",
      "dispatch-guard",
    );
  if (saved.retired === "no child found")
    return outcome(t, [], "use a non-abandoned dispatch when recording a child", "dispatch-guard");
  const worker = t.worker as string;
  const status = checkExisting(t, saved, worker);
  if (typeof status !== "string") return status;
  const replay = status === "replay";
  const decision = replay ? "none; dispatch already recorded" : "none; dispatch recorded";
  const { lines, willWritePlan } = replay
    ? { lines: undefined, willWritePlan: false }
    : buildUpdate(t, saved, worker);
  if (willWritePlan && m.findPlanOwner(t.plan) === undefined) deferNow("item mode");
  const verifyOff = t.selection === undefined && dispatchVerifyOff(t.env);
  const nextBook = replay ? undefined : dump(updatedBook(t, key));
  const recordGate = preparePassGate(t);
  return {
    lines,
    result: finishResult(t.selection, verifyOff, decision, [], [], true),
    commit: (write) => {
      let checkNotes: string[] = [];
      let writeCheck: (() => boolean) | undefined;
      if (t.selection !== undefined) {
        const bound = bindSelection(t.selection, key);
        if (!bound.ok) return bound.error;
        checkNotes = bound.notes;
        writeCheck = bound.writeCheck;
      }
      if (willWritePlan) {
        let res: CommandResult;
        try {
          res = write();
        } catch (error) {
          if (t.selection !== undefined) return PLAN_WRITE_ERROR;
          throw error;
        }
        if (res.status !== "handled" || res.exitCode !== 0) return res;
      }
      if (nextBook !== undefined && !writeAtomic(t.plan.path + ".dispatch.json", nextBook)) {
        return PLAN_WRITE_ERROR;
      }
      const gateNotes = runPassGate(recordGate);
      const checkOk = writeCheck === undefined ? true : writeCheck();
      return finishResult(t.selection, verifyOff, decision, gateNotes, checkNotes, checkOk);
    },
  };
}
