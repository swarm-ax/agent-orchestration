import { lstatSync } from "node:fs";

import { isDict, pyJsonLoads, type PyJson } from "../commands/landing/forge/py-json.ts";
import { pyTruthy } from "../commands/landing/forge/py-value.ts";
import { ledgerLines } from "../commands/ledger/reader.ts";
import { entryRole, parsePme } from "../commands/review/ledger-fields.ts";
import { runKey } from "../commands/shared/run-id.ts";
import { HANDBACK_OUTCOMES, stampOf } from "../outcomes/rows.ts";
import type { HandbackLookup } from "./handback-lookup.ts";
import type { ReportRequest } from "./handback-report.ts";
import { deferNow } from "./types.ts";

export type HandbackRow = Record<string, PyJson>;
type Row = HandbackRow;
const EVENTS = ["select", "dispatch", "complete", "dispatch-check"];

function rung(row: Row): string {
  const { effective, provider, model, effort } = row;
  let value = effective;
  if (!pyTruthy(effective) && row.event === "select") {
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
    for (const receipts of [active, matching])
      receipts.forEach((entry, id) => {
        if (entry.ref === ref) receipts.delete(id);
      });
    return;
  }
  active.delete(slot);
  if (!HANDBACK_OUTCOMES.includes(row.outcome)) matching.delete(slot);
  else if (matches) matching.set(slot, { ...item, row: { ...matching.get(slot)?.row, ...row } });
}

function selection(active: Map<string, Active>, item: Active, slot: string): Active | undefined {
  const event = item.row.event;
  if (event === "select") return item;
  if ((event !== "dispatch" && event !== "dispatch-check") || item.run === undefined)
    return undefined;
  const seedKey = key(item.ref, undefined);
  const seed = active.get(seedKey)?.row ?? {};
  active.delete(seedKey);
  return {
    ...item,
    row: { ...seed, effective: rung(seed) || null, ...active.get(slot)?.row, ...item.row },
  };
}

function binds(
  item: Active,
  active: ReadonlyMap<string, Active>,
  dispatches: Map<string, string>,
  canon: (rung: string) => string | undefined,
): boolean {
  const { ref, run, row } = item;
  if (row.event !== "dispatch-check" || row.result !== "ok")
    return entryRole(row) === "implementer";
  const observed = rung(row);
  if (run === undefined || observed === "") return false;
  const slot = key(ref, run);
  dispatches.set(ref, slot);
  const seed = active.get(slot) ?? active.get(key(ref, undefined));
  if (seed === undefined) return false;
  const selected = canon(rung(seed.row));
  const actual = canon(observed);
  return selected !== undefined && selected.toLowerCase() === actual?.toLowerCase();
}

function receiptOf(row: Row, now: number, hours: number): Active | undefined {
  const ref = row.ref;
  if (typeof ref !== "string" || ref === "") return undefined;
  if (row.event !== "complete") {
    const ts = stampOf(row.ts);
    if (ts === undefined || now < ts || now - ts > hours * 3_600_000_000) return undefined;
  }
  const run = receiptRun(row);
  return { ref, run, row };
}

function activeReceipt(
  rows: Iterable<Row>,
  rawRun: string | true | undefined,
  now: number,
  hours: number,
  canon: (rung: string) => string | undefined,
): Active | undefined {
  const givenRun = runKey(rawRun);
  const matches = (run: string | undefined) => run !== undefined && run === givenRun;
  const active = new Map<string, Active>();
  const matching = new Map<string, Active>();
  const selects = new Map<string, string>();
  const dispatches = new Map<string, string>();
  for (const row of rows) {
    const item = receiptOf(row, now, hours);
    if (item === undefined || !binds(item, active, dispatches, canon)) continue;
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

function* scopedRows(
  rows: Iterable<Row>,
  ref: string,
  raw: string,
  repo: string,
  alias: (name: string) => string,
): Generator<Row, void, undefined> {
  if (repo === "") return;
  for (const row of rows) {
    if (typeof row.event !== "string" || !EVENTS.includes(row.event)) continue;
    if (
      (row.ref === ref || row.ref === raw) &&
      typeof row.repo === "string" &&
      alias(row.repo) === repo
    )
      yield row;
  }
}

export const receiptRun = (row: Row): string | undefined =>
  runKey(Object.hasOwn(row, "worker_run") ? row.worker_run : row.run_id);

export type HandbackSnapshot = { rows: Row[]; strict: boolean; check: () => void };

export function handbackSnapshot(path: string): HandbackSnapshot {
  const stat = () => {
    const info = lstatSync(path, { throwIfNoEntry: false, bigint: true });
    return info && `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  };
  const before = stat();
  const rows: Row[] = [];
  let strict = true;
  for (const { text } of ledgerLines(path, { stable: true })) {
    if (text.trim() === "") continue;
    const decoded = pyJsonLoads(text, false, true);
    if (isDict(decoded)) rows.push(Object.fromEntries(decoded));
    else strict = false;
  }
  const check = (): void => {
    if (before !== stat()) deferNow("handback ledger changed");
  };
  check();
  return { rows, strict, check };
}
export function handbackAttribution(
  request: ReportRequest,
  lookup: HandbackLookup,
  invalidEffective: boolean,
  source: readonly HandbackRow[],
  canon: (rung: string) => string | undefined,
): { run: string; effective: string; receipt: HandbackRow } {
  const { flags, ref: raw } = request;
  const { alias, repo, ref, hours, now } = lookup;
  const rawRun = flags.get("--run-id");
  const givenRun = runKey(rawRun);
  const rows = [...scopedRows(source, ref, raw.trim(), repo, alias)];
  const active = activeReceipt(rows, rawRun, now, hours, canon);
  const run = givenRun ?? (rawRun === undefined ? (active?.run ?? "") : "");
  const effective = flags.has("--effective")
    ? invalidEffective
      ? ""
      : (request.effective ?? "")
    : rung(active?.row ?? {});
  const recent = rows.findLast(
    (row) =>
      row.ref === ref &&
      row.event === "complete" &&
      HANDBACK_OUTCOMES.includes(row.outcome) &&
      rung(row) === effective &&
      receiptRun(row) !== undefined &&
      entryRole(row) === "implementer",
  );
  return { run, effective, receipt: active?.row ?? recent ?? {} };
}
