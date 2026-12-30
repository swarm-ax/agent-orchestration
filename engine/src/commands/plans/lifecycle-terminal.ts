import { lstatSync } from "node:fs";

import { precheckStrictGateIndex } from "../ledger/gate-state.ts";
import { deferOnUnsafeLock } from "../shared/lock-db.ts";
import { deferNow } from "../shared/result.ts";
import {
  save,
  dump,
  receipts,
  transition,
  type Book,
  type Receipt,
} from "./completion-receipts.ts";
import * as m from "./item-meta.ts";
import { advance } from "./item-ready.ts";
import { decideMilestone } from "./lifecycle-milestone.ts";
import type { Plan, PlansEnv } from "./plan-file.ts";
import { itemsLayout, render, stateKind, type Layout, type Row } from "./table.ts";

export { decideMilestone, save, receipts, transition };
export type { Receipt };

/** Read-only check matching `gate.passed()` when `<ledger>.gates.json` exists. */
export function requireCleanGateIndex(gateLedger: string | undefined): void {
  if (gateLedger === undefined) return;
  const index = gateLedger + ".gates.json";
  const lockPath = index + ".lock.sqlite";
  deferOnUnsafeLock(lockPath);
  if (lstatSync(lockPath, { throwIfNoEntry: false }) === undefined)
    deferNow("gate index lock missing");
  try {
    precheckStrictGateIndex(index, (state) => {
      if (state.size === 0) deferNow("gate index is empty");
      state.forEach((_entry, key) => {
        if (key.startsWith("item-lifecycle:")) deferNow("gate index holds an item-lifecycle entry");
      });
    });
  } catch (error) {
    if (typeof (error as NodeJS.ErrnoException).code !== "string") throw error;
    deferNow("gate index is not a readable plain file");
  }
}

export type TerminalEvent = {
  item: string;
  worker: string;
  run_id: string;
  state?: string | undefined;
  key: string;
};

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
  event: TerminalEvent,
  book: Book,
  host: m.Host,
  stamp: string,
): {
  lines?: string[] | undefined;
  before?: string | undefined;
  after: string[];
  refusal?: string | undefined;
} {
  const target = event.state ?? "";
  let record = book[event.key];
  if (record !== undefined && record.target !== target)
    return { after: [], refusal: "reuse the state already recorded for this completion" };
  let before: string | undefined;
  if (record === undefined) {
    if (!m.afterIds(m.cellOf(row, extra, "threads")).includes(event.worker))
      return { after: [], refusal: "use a child assigned to this item" };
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
    before = dump(book);
  }
  const done = (s: string) => stateKind(s, host.folded) === "done";
  const changes =
    record.applied !== true &&
    record.state === row.state &&
    row.state !== target &&
    !done(row.state);
  const lines = changes
    ? render(plan, layout, new Map([[row, new Map([["state", target]])]]), stamp, undefined, {
        extra,
        folded: host.folded,
        unblocks: host.unblocks,
      })
    : undefined;
  const after: string[] = [];
  if (record.applied !== true) {
    record.applied = true;
    after.push(dump(book));
  }
  if (done(changes ? target : row.state) && retireOpenDispatches(book, row.id))
    after.push(dump(book));
  return { lines, before, after };
}

function harnessOwner(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const explicit = m.pyStrip(env.AGENT_ORCHESTRATION_HARNESS ?? "");
  const t3 = m.pyStrip(env.T3CODE_THREAD_ID ?? "");
  const codex = m.pyStrip(env.CODEX_THREAD_ID ?? "");
  const harness = explicit !== "" ? explicit : t3 !== "" ? "t3" : codex !== "" ? "codex" : "";
  const value = harness === "t3" ? t3 : harness === "codex" ? codex : "";
  return value !== "" && m.isThreadIdWithin(value, 200) ? value : undefined;
}

export function ownerAction(plan: Plan, env: PlansEnv, written: boolean, decision: string): string {
  if (!written || m.findPlanOwner(plan) !== undefined) return decision;
  const name = plan.path.split("/").pop() ?? plan.path;
  const owner = harnessOwner(env.env) ?? "<owning-thread-id>";
  const prefix = `add Owner thread: ${owner} as the first field under Current state in ${m.shown(name)}`;
  return decision === "none" || decision.startsWith("none;")
    ? prefix
    : `${prefix}; then ${decision}`;
}

export function formatTerminalOutput(
  env: PlansEnv,
  host: m.Host,
  planPath: string,
  current: Plan,
  book: Book,
  completed: ReadonlySet<string>,
  reports: readonly string[],
  retro: string | undefined,
  written: boolean,
  itemTarget: (plan: Plan, env: PlansEnv) => string,
): string[] | undefined {
  const output: string[] = [];
  if (retro !== undefined) output.push("advisory: " + retro);
  for (const key of reports) {
    output.push(`event: ${key}`);
    output.push(`report: orch.py report --event ${key} --kind update`);
  }
  const finalLayout = itemsLayout(current);
  if (finalLayout === undefined) return undefined;
  const open = Object.entries(book).flatMap(([key, r]) =>
    r.thread === undefined && r.retired === undefined ? [{ key, item: r.item, step: r.step }] : [],
  );
  const lines = advance(host, current, finalLayout, open, (r) => {
    if (!r.after.some((dep) => completed.has(dep))) return [];
    const step = transition("successor", r.id, [...r.after].sort());
    if (Object.hasOwn(book, transition("launch", planPath, r.id, step))) return [];
    return [`reserve: orch.py item ${itemTarget(current, env)} ${r.id} --dispatch ${step}`];
  });
  const last = lines[lines.length - 1];
  if (last !== undefined && last.startsWith("action: ")) {
    const base = last.slice("action: ".length);
    lines[lines.length - 1] = "action: " + ownerAction(current, env, written, base);
  }
  output.push(...lines);
  return output;
}
