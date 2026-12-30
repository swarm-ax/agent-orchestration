import { ledgerLines } from "../commands/ledger/reader.ts";
import { truthy } from "../commands/retro/ledger.ts";
import { entryRole, parsePme } from "../commands/review/ledger-fields.ts";
import { runKey } from "../commands/shared/run-id.ts";
import { stampOf } from "../outcomes/rows.ts";
import { deferNow } from "./types.ts";

type Row = Record<string, unknown>;
const OUTCOMES = ["incomplete", "blocked-design"];
const EVENTS = ["select", "dispatch", "complete", "dispatch-check"];

export function rung(row: Row): string {
  const { effective, provider, model, effort } = row;
  let value = effective;
  if (!truthy(effective) && row.event === "select") {
    if ([provider, model, effort].every((part) => typeof part === "string" && part !== ""))
      value = `${provider as string}:${model as string}@${effort as string}`;
  }
  return typeof value === "string" && parsePme(value) !== undefined ? value : "";
}

type Active = { ref: string; run: string | undefined; row: Row };

const key = (ref: string, run: string | undefined) => JSON.stringify([ref, run ?? null]);

function closeReceipt(
  active: Map<string, Active>,
  matching: Map<string, Active>,
  item: Active,
  slot: string,
  matches: boolean,
): void {
  const { ref, run, row } = item;
  if (run === undefined) {
    for (const [id, entry] of active) if (entry.ref === ref) active.delete(id);
    for (const [id, entry] of matching) if (entry.ref === ref) matching.delete(id);
    return;
  }
  active.delete(slot);
  if (typeof row.outcome !== "string" || !OUTCOMES.includes(row.outcome)) matching.delete(slot);
  else if (matches) matching.set(slot, { ...item, row: { ...matching.get(slot)?.row, ...row } });
}

function selection(active: Map<string, Active>, item: Active, slot: string): Active | undefined {
  if (item.row.event === "select") return item;
  if (item.row.event !== "dispatch" || item.run === undefined) return undefined;
  const seedKey = key(item.ref, undefined);
  const seed = active.get(seedKey)?.row ?? {};
  active.delete(seedKey);
  return {
    ...item,
    row: { ...seed, effective: rung(seed), ...active.get(slot)?.row, ...item.row },
  };
}

function receiptOf(row: Row, now: number, hours: number): Active | undefined {
  const ref = row.ref;
  if (typeof ref !== "string") return undefined;
  if (row.event !== "complete") {
    const ts = stampOf(row.ts);
    if (ts === undefined || now < ts || now - ts > hours * 3_600_000_000) return undefined;
  }
  const run = runKey(Object.hasOwn(row, "worker_run") ? row.worker_run : row.run_id);
  if (row.event === "dispatch-check" && row.result === "ok") {
    if (run !== undefined && rung(row) !== "") deferNow("handback dispatch binding needs Python");
    return undefined;
  }
  return entryRole(row) === "implementer" ? { ref, run, row } : undefined;
}

export function activeReceipt(
  rows: Generator<Row, void, undefined>,
  rawRun: string | true | undefined,
  now: number,
  hours: number,
): Active | undefined {
  const givenRun = runKey(rawRun);
  const matches = (run: string | undefined) => run !== undefined && run === givenRun;
  const active = new Map<string, Active>();
  const matching = new Map<string, Active>();
  const selects = new Map<string, string>();
  const dispatches = new Map<string, string>();
  for (const row of rows) {
    const item = receiptOf(row, now, hours);
    if (item === undefined) continue;
    const { ref, run } = item;
    const slot = key(ref, run);
    if (row.event === "complete") {
      closeReceipt(active, matching, item, slot, matches(run));
      continue;
    }
    const current = selection(active, item, slot);
    if (current === undefined) continue;
    active.set(slot, current);
    if (matches(run)) matching.set(slot, current);
    if (run !== undefined) (row.event === "select" ? selects : dispatches).set(ref, slot);
  }
  const candidates =
    givenRun !== undefined && matching.size > 0
      ? [...matching.values()]
      : [...active.values()].filter((item) => givenRun === undefined || item.run === undefined);
  const candidate = candidates.length === 1 ? candidates[0] : undefined;
  if (candidate === undefined || rawRun !== undefined) return candidate;
  const latest = dispatches.get(candidate.ref) ?? selects.get(candidate.ref);
  return latest === undefined || active.has(latest) ? candidate : undefined;
}

export function* scopedRows(
  ledger: string,
  ref: string,
  raw: string,
  repo: string,
  alias: (name: string) => string,
): Generator<Row, void, undefined> {
  if (repo === "") return;
  for (const line of ledgerLines(ledger, { events: EVENTS, refs: [ref, raw], stable: true })) {
    const row = JSON.parse(line.text) as Row | null;
    if (row === null || typeof row.event !== "string" || !EVENTS.includes(row.event)) continue;
    if (
      (row.ref === ref || row.ref === raw) &&
      typeof row.repo === "string" &&
      alias(row.repo) === repo
    )
      yield row;
  }
}
