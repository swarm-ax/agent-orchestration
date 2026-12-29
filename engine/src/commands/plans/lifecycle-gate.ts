import { basename, dirname, join } from "node:path";

import type { PyJson } from "../landing/forge/py-json.ts";
import { prepareCommandGate } from "../ledger/command-gate.ts";
import { gateDigest, gateLabel } from "../ledger/gate-rows.ts";
import { GATE_RECORD_WARNING } from "../ledger/gate-state.ts";
import { transition, type Book, type Receipt } from "./completion-receipts.ts";
import { advance } from "./item-ready.ts";
import { itemTarget } from "./item-threads.ts";
import { planRepo } from "./plan-fields.ts";

type AdvanceArgs = Parameters<typeof advance>;
export type OwnerCtx = {
  host: AdvanceArgs[0];
  findPlanOwner: (plan: AdvanceArgs[1]) => string | undefined;
  shown: (name: string) => string;
  getLayout: (plan: AdvanceArgs[1]) => AdvanceArgs[2] | undefined;
};

const openRequests = (book: Book): AdvanceArgs[3] =>
  Object.entries(book).flatMap(([key, r]) =>
    r.thread === undefined && r.retired === undefined ? [{ key, item: r.item, step: r.step }] : [],
  );

const toPyJsonMap = (obj: Record<string, unknown>): Map<string, PyJson> => {
  const out = new Map<string, PyJson>();
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean")
      out.set(k, v);
    else if (typeof v === "object" && !Array.isArray(v))
      out.set(k, toPyJsonMap(v as Record<string, unknown>));
  }
  return out;
};

export function conflictGate(
  env: Parameters<typeof itemTarget>[1],
  defaultRepo: string | undefined,
  plan: AdvanceArgs[1],
  item: string,
  eventKey: string,
  eventRaw: Record<string, string>,
  fields: Record<string, string>,
  receipt: Receipt | undefined,
  localNow: string,
): () => string[] {
  const repo = planRepo(plan, defaultRepo);
  const ledger = join(dirname(env.assetsPath), "ledger.jsonl");
  return prepareCommandGate(env, ledger, {
    gate: "item-lifecycle",
    label: gateDigest([plan.path, eventKey]).slice(0, 12) + ":" + gateLabel(item),
    root: env.cwd,
    now: "",
    preciseNow: localNow,
    ...(repo === undefined ? {} : { repo }),
    hold: { reason: "milestone-conflict" },
    inputs: new Map<string, PyJson>([
      ["event", toPyJsonMap(eventRaw)],
      ["fields", toPyJsonMap(fields)],
      ["receipt", receipt === undefined ? null : toPyJsonMap(receipt)],
    ]),
  });
}

export function runConflictGates(gates: ReadonlyArray<() => string[]>): string[] {
  const notes: string[] = [];
  for (const record of gates) {
    try {
      notes.push(...record());
    } catch {
      notes.push(GATE_RECORD_WARNING);
    }
  }
  return notes;
}

function ownerAction(
  plan: AdvanceArgs[1],
  written: boolean,
  decision: string,
  ctx: OwnerCtx,
): string {
  if (!written || ctx.findPlanOwner(plan) !== undefined) return decision;
  const prefix = `add Owner thread: <owning-thread-id> as the first field under Current state in ${ctx.shown(basename(plan.path))}`;
  return decision === "none" || decision.startsWith("none;")
    ? prefix
    : `${prefix}; then ${decision}`;
}

export function formatLifecycleOutput(
  env: Parameters<typeof itemTarget>[1],
  ctx: OwnerCtx,
  planPath: string,
  current: AdvanceArgs[1],
  book: Book,
  reports: ReadonlyMap<string, boolean>,
  completed: ReadonlySet<string>,
  conflicts: readonly string[],
  retro: string | undefined,
  written: boolean,
): string[] {
  const output: string[] = [];
  if (retro !== undefined) output.push("advisory: " + retro);
  for (const conflict of conflicts.slice(0, 10)) output.push("conflict: " + conflict);
  reports.forEach((report, key) => {
    output.push(`event: ${key}`);
    if (report) output.push(`report: orch.py report --event ${key} --kind update`);
  });
  const anyReport = [...reports.values()].some(Boolean);
  if (completed.size === 0) {
    const decisions: string[] = [];
    if (anyReport) decisions.push("run the listed report commands");
    if (conflicts.length > 0)
      decisions.push("reconcile the listed milestone conflicts and replay those events");
    const decision = decisions.join("; then ") || (reports.size > 0 ? "silent" : "none");
    output.push("action: " + ownerAction(current, written, decision, ctx));
    return output;
  }
  const finalLayout = ctx.getLayout(current);
  if (finalLayout === undefined) throw new Error("unsupported Items table");
  const lines = advance(ctx.host, current, finalLayout, openRequests(book), (r) => {
    if (!r.after.some((dep) => completed.has(dep))) return [];
    const step = transition("successor", r.id, [...r.after].sort());
    if (Object.hasOwn(book, transition("launch", planPath, r.id, step))) return [];
    return [`reserve: orch.py item ${itemTarget(current, env)} ${r.id} --dispatch ${step}`];
  });
  const last = lines[lines.length - 1];
  if (last !== undefined && last.startsWith("action: ")) {
    const base = last.slice("action: ".length);
    const parts = (base === "none" ? [] : base.split("; then ")).filter(
      (p) => anyReport || p !== "run the listed report commands",
    );
    if (anyReport && !parts.includes("run the listed report commands"))
      parts.push("run the listed report commands");
    if (conflicts.length > 0)
      parts.push("reconcile the listed milestone conflicts and replay those events");
    lines[lines.length - 1] =
      "action: " + ownerAction(current, written, parts.join("; then ") || "none", ctx);
  }
  output.push(...lines);
  return output;
}
