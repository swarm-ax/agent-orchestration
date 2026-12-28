// Ref collection, lag/open-done analysis, and plan receipt formatting for `item sync`.
import { createHash } from "node:crypto";
import { basename } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { pyDumps } from "../landing/forge/executable.ts";
import { isDict, isList, type PyJson } from "../landing/forge/py-json.ts";
import type { ForgeState } from "./forge-cache.ts";
import { afterIds, cellOf, extraColumns, ITEM_ID } from "./item-meta.ts";
import { itemTarget, storedTags } from "./item-threads.ts";
import { forgeRefs, planRepo } from "./plan-fields.ts";
import { OWNER, stateKind, type Layout, type Row } from "./table.ts";

export { itemTarget };

const WAIT_REV = pythonRegex(
  String.raw`\b(?:awaiting|wait(?:ing)? for) (?:a )?review(?=\s*(?:$|[).,;]))`,
  "ig",
);
const BLOCKER = pythonRegex(
  String.raw`\b(?:after|awaiting|blocked|depend(?:s|ent)? on|dependency|prerequisite|requires|until|wait(?:ing)? (?:for|on))\b`,
  "i",
);
const DROPPED = pythonRegex(String.raw`^\s*dropped\b`, "i");
const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export type SyncRow<R extends { id: string } = Row> = {
  row: R;
  ref: string;
  needs: boolean;
  refs: Set<string>;
  ok: boolean;
  done: Set<string>;
};
export type OpenDone<R extends { id: string } = Row> = { row: R; refs: string[] };

export const sig = (r: SyncRow): string =>
  JSON.stringify([r.row.id, r.row.state, r.ref, [...r.refs].sort(byCode)]);
export const countsOf = <R extends { id: string }>(rows: readonly R[]): Map<string, number> =>
  rows.reduce((acc, r) => acc.set(r.id, (acc.get(r.id) ?? 0) + 1), new Map<string, number>());

export function addWanted(wanted: Map<string, Set<number>>, key: string): void {
  const at = key.lastIndexOf("#");
  const repo = key.slice(0, at);
  wanted.set(repo, (wanted.get(repo) ?? new Set<number>()).add(Number(key.slice(at + 1))));
}

export function preflightTags(layout: Layout): void {
  const extra = extraColumns(layout);
  for (const row of layout.rows)
    storedTags(cellOf(row, extra, "thread_harnesses"), afterIds(cellOf(row, extra, "threads")));
}

type RefHost = {
  folded: Parameters<typeof stateKind>[1];
  defaultRepo: string | undefined;
  forge: { batchSize: number };
};

export function collectBoardRows<R extends { id: string; state: string; ref: string }>(
  rows: readonly R[],
  defRepo: string | undefined,
  folded: RefHost["folded"],
  batchSize: number,
  wanted: Map<string, Set<number>>,
): SyncRow<R>[] {
  return rows.map((row): SyncRow<R> => {
    const e: SyncRow<R> = {
      row,
      ref: row.ref,
      needs: false,
      refs: new Set(),
      ok: true,
      done: new Set(),
    };
    const kind = stateKind(row.state, folded);
    const done = kind === "done" && !DROPPED.test(row.state);
    if (kind === undefined || kind === "blocked" || (kind === "done" && !done)) return e;
    if (!done && BLOCKER.test(row.state.replace(WAIT_REV, ""))) return e;
    const found = forgeRefs(row.ref, defRepo, batchSize);
    if (done) e.done = found.refs;
    else [e.refs, e.ok] = [found.refs, found.complete];
    for (const key of found.refs) addWanted(wanted, key);
    return e;
  });
}

export function collectRefs(
  plan: { plain: string[]; span: readonly [number, number] | undefined },
  layout: Layout | undefined,
  host: RefHost,
): { rows: SyncRow[]; wanted: Map<string, Set<number>> } {
  const wanted = new Map<string, Set<number>>();
  const defRepo = plan.span === undefined ? undefined : planRepo(plan, host.defaultRepo);
  const rows = (layout?.rows ?? []).map((row): SyncRow => {
    const ref = layout === undefined ? "" : cellOf(row, layout.columns, "ref");
    const needs = row.wide && OWNER.exec(row.owner)?.[2] !== undefined;
    if (!row.wide) return { row, ref, needs, refs: new Set(), ok: true, done: new Set() };
    const [e] = collectBoardRows(
      [{ ...row, ref }],
      defRepo,
      host.folded,
      host.forge.batchSize,
      wanted,
    );
    return { ...(e as SyncRow<Row & { ref: string }>), row, needs };
  });
  return { rows, wanted };
}

export function analyze<R extends { id: string }>(
  rows: readonly SyncRow<R>[],
  states: ReadonlyMap<string, ForgeState>,
): { lagging: SyncRow<R>[]; incomplete: boolean; openDone: OpenDone<R>[] } {
  const counts = countsOf(rows.map((r) => r.row));
  const [lagging, openDone]: [SyncRow<R>[], OpenDone<R>[]] = [[], []];
  let incomplete = false;
  for (const r of rows) {
    const resolved = r.ok && [...r.refs].every((ref) => states.has(ref));
    incomplete ||= !resolved;
    const closed = [...r.refs].every(
      (ref) => states.get(ref) === "closed" || states.get(ref) === "merged",
    );
    const unique = ITEM_ID.test(r.row.id) && counts.get(r.row.id) === 1;
    if (r.refs.size > 0 && resolved && closed && unique) lagging.push(r);
    const open = [...r.done].filter((ref) => states.get(ref) === "open").sort(byCode);
    if (open.length > 0) openDone.push({ row: r.row, refs: open });
  }
  return { lagging, incomplete, openDone };
}

function dumpsUtf8(v: PyJson): string {
  if (isList(v)) return `[${v.map(dumpsUtf8).join(",")}]`;
  if (!isDict(v)) return JSON.stringify(v);
  const parts: string[] = [];
  v.forEach((item, k) => parts.push(`${JSON.stringify(k)}:${dumpsUtf8(item)}`));
  return `{${parts.join(",")}}`;
}

export function receiptLine(
  planPath: string,
  layout: Layout | undefined,
  active: ReadonlyMap<string, ReadonlySet<number>>,
  states: ReadonlyMap<string, ForgeState>,
  incomplete: boolean,
  openDone: readonly OpenDone[],
): string {
  const obs: PyJson[] = [...active.keys()].sort(byCode).flatMap((r) => {
    const set = active.get(r);
    const nums = set === undefined ? [] : [...set].sort((a, b) => a - b);
    return nums.map((n): PyJson => [r, n, states.get(`${r}#${n}`) ?? null]);
  });
  const extra = layout === undefined ? new Map<string, number>() : extraColumns(layout);
  const items: PyJson[] = (layout?.rows ?? []).map((row): PyJson => {
    const threads = afterIds(cellOf(row, extra, "threads"));
    const th = new Map<string, PyJson>();
    storedTags(cellOf(row, extra, "thread_harnesses"), threads).forEach((v, k) => th.set(k, v));
    const ref = layout === undefined ? "" : cellOf(row, layout.columns, "ref");
    const m = new Map<string, PyJson>();
    m.set("id", row.id);
    m.set("state", row.state);
    m.set("ref", ref);
    m.set("owner", row.owner);
    m.set(
      "threads",
      threads.map((x): PyJson => x),
    );
    m.set("thread_harnesses", th);
    return m;
  });
  const doc = new Map<string, PyJson>();
  doc.set("plan", basename(planPath));
  doc.set("items", items);
  doc.set("observations", obs);
  doc.set("incomplete", incomplete);
  if (openDone.length > 0)
    doc.set(
      "open_done",
      openDone.map(({ row, refs }): PyJson => [row.id, refs.map((x): PyJson => x)]),
    );
  const hash = createHash("sha256")
    .update(pyDumps([doc]))
    .digest("hex")
    .slice(0, 32);
  doc.set("id", `plan-${hash}`);
  return `plan receipt: ${dumpsUtf8(doc)}`;
}
