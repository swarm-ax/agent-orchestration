import { createHash } from "node:crypto";

import {
  cells,
  decode,
  endMarker,
  fail,
  names,
  parseTable,
  special,
  startMarker,
} from "./boundary.ts";
import type { Column, Key, Table } from "./boundary.ts";
import { addThread, emptyItem, liveThreads, scalarColumns, splitIds } from "./crdt.ts";
import type { Clock, PlanItem, PlanState } from "./crdt.ts";

export type ProjectionStatus =
  | { status: "synced"; digest: string }
  | { status: "deferred"; digest: string; reason: string };

export function digest(bytes: string | Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function tableDigest(table: Table): string {
  return digest(table.source.slice(table.start, table.end));
}

function threadHarnesses(raw: string): Record<string, unknown> {
  if (!raw || raw === "-" || raw === "—") return {};
  const value: unknown = JSON.parse(raw) as unknown;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    fail("invalid Thread harnesses");
  return value as Record<string, unknown>;
}

function importRow(columns: Column[], row: string[], clock: Clock): PlanItem {
  let item = emptyItem();
  let threads: string[] = [];
  let harnesses: Record<string, unknown> = {};
  const custom: [string, { value: string; clock: Clock }][] = [];
  for (const indexed of columns.entries()) {
    const [i, { name, key }] = indexed;
    const raw = row[i] ?? "";
    const value = decode(raw);
    if (key === undefined) custom.push([name, { value: raw, clock }]);
    else if (key === "threads") threads = splitIds(value);
    else if (key === "harnesses") harnesses = threadHarnesses(value);
    else if (key === "rejected") item.rejectedDecisions = [...new Set(splitIds(value))].sort();
    else if (key !== "id") item.fields[key] = { value, clock };
  }
  item.customColumns = Object.fromEntries(custom);
  for (const thread of threads) {
    const harness = Object.hasOwn(harnesses, thread) ? harnesses[thread] : undefined;
    item = addThread(item, thread, typeof harness === "string" ? harness : "", clock);
  }
  return item;
}

export function importTable(table: Table, clock: Clock): PlanState {
  return Object.fromEntries(
    [...table.rows].map(([id, row]) => [id, importRow(table.columns, row, clock)]),
  );
}

function isMultiline(value: string): boolean {
  return value.includes("\r") || value.includes("\n");
}

function encode(value: string): string {
  if (isMultiline(value)) fail("multiline cell");
  return ` ${value.replaceAll("\\", "\\\\").replaceAll("|", "\\|")} `;
}

function itemValues(item: PlanItem, id: string): Partial<Record<Key, string>> {
  const threads = liveThreads(item);
  const harnesses = [...threads].filter(([, harness]) => harness !== "");
  const values = Object.fromEntries(
    Object.entries(item.fields).map(([key, register]) => [key, register.value]),
  );
  return {
    ...values,
    id,
    threads: [...threads.keys()].join(", "),
    harnesses: harnesses.length ? JSON.stringify(Object.fromEntries(harnesses)) : "",
    rejected: item.rejectedDecisions.join(", "),
  };
}

function renderCell(
  column: Column,
  item: PlanItem,
  values: Partial<Record<Key, string>>,
  original?: string,
): string {
  if (column.key === undefined) {
    const raw = Object.hasOwn(item.customColumns, column.name)
      ? (item.customColumns[column.name]?.value ?? " ")
      : " ";
    if (isMultiline(raw) || cells(`|${raw}|`).length !== 1) fail("invalid opaque cell");
    return raw;
  }
  const value = values[column.key] ?? "";
  return original !== undefined && decode(original) === value ? original : encode(value);
}

function addColumns(
  table: Table,
  entries: (readonly [string, PlanItem, Partial<Record<Key, string>>])[],
): Column[] {
  const columns = [...table.columns];
  const present = new Set(columns.map(({ key }) => key));
  const custom = new Set(columns.filter(({ key }) => key === undefined).map(({ name }) => name));
  const defined = new Set(
    entries.flatMap(([, , values]) =>
      Object.keys(values).filter((key) => (values[key as Key] ?? "") !== ""),
    ),
  );
  for (const [key, name] of Object.entries({ ...scalarColumns, ...special })) {
    if (!present.has(key as Key) && defined.has(key))
      columns.push({ key: key as Key, name, raw: encode(name) });
  }
  for (const name of [
    ...new Set(entries.flatMap(([, item]) => Object.keys(item.customColumns))),
  ].sort()) {
    if (custom.has(name)) continue;
    if (!name.trim() || name !== name.trim() || names.has(name.toLowerCase()))
      fail("invalid opaque header");
    columns.push({ name, raw: encode(name) });
  }
  return columns;
}

export function renderTable(table: Table, state: PlanState): { bytes: Buffer; digest: string } {
  const ids = new Set([...table.rows.keys(), ...Object.keys(state).sort()]);
  const entries = [...ids].flatMap((id) => {
    const item = Object.hasOwn(state, id) ? state[id] : undefined;
    return item ? [[id, item, itemValues(item, id)] as const] : [];
  });
  const columns = addColumns(table, entries);
  const rows = entries.map(([id, item, values]) => {
    const original = table.rows.get(id);
    return columns.map((col, i) => renderCell(col, item, values, original?.[i]));
  });
  const frame = [
    columns.map(({ raw }) => raw),
    columns.map((_, i) => table.separator[i] ?? " --- "),
    ...rows,
  ].map((row) => `|${row.join("|")}|`);
  const block = [startMarker, ...frame, endMarker, ""].join(table.eol);
  const bytes = Buffer.from(
    table.source.slice(0, table.start) + block + table.source.slice(table.end),
  );
  const parsed = parseTable(bytes);
  if (
    !parsed ||
    parsed.rows.size !== entries.length ||
    entries.some(([id]) => !parsed.rows.has(id))
  )
    fail("rendered row IDs differ");
  return { bytes, digest: digest(block) };
}
