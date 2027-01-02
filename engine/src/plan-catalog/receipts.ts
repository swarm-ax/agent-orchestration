import { readFileSync } from "node:fs";

import { pythonRegex } from "../parity/regex.ts";
import type { PlanState } from "./crdt.ts";
import { stateKind } from "./states.ts";
import type { StatePrefixes } from "./states.ts";

export type Reservation = { request: string; item: string; step: string };
type Record = { [field: string]: unknown };

const receiptKey = pythonRegex(String.raw`^(?:launch|complete|milestone)-[0-9a-f]{32}\Z`);

function isObject(value: unknown): value is Record {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validRecord(key: string, record: unknown): record is Record {
  if (!receiptKey.test(key) || !isObject(record)) return false;
  const text = (field: string) => typeof record[field] === "string";
  const milestone = key.startsWith("milestone-");
  return (
    ["item", "step", "state"].every(text) &&
    ["thread", "harness", "run", "repo"].every(
      (field) => !Object.hasOwn(record, field) || text(field),
    ) &&
    (!milestone ||
      (typeof record.report === "boolean" &&
        isObject(record.event) &&
        isObject(record.before) &&
        isObject(record.changes))) &&
    (!Object.hasOwn(record, "applied") || typeof record.applied === "boolean") &&
    (!Object.hasOwn(record, "retired") ||
      record.retired === "item closed" ||
      record.retired === "no child found") &&
    (!key.startsWith("complete-") || (text("target") && text("thread")))
  );
}

/** Validate decoded dispatch receipts JSON; throws on malformed input. */
export function parseReceipts(text: string): Map<string, Record> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const entries = isObject(parsed) ? Object.entries(parsed) : undefined;
  if (entries === undefined || !entries.every(([key, record]) => validRecord(key, record))) {
    throw new Error(
      "Invalid dispatch receipts: restore the plan's dispatch receipts before retrying",
    );
  }
  return new Map(entries as [string, Record][]);
}

/** Python `_dispatch_receipts`: no file means no receipts; anything unreadable or malformed fails closed. */
export function readReceipts(planPath: string): Map<string, Record> {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(
      readFileSync(planPath + ".dispatch.json"),
    );
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return new Map();
    throw new Error(
      "Invalid dispatch receipts: restore the plan's dispatch receipts before retrying",
    );
  }
  return parseReceipts(text);
}

/** Python `_pending_dispatch`: unsettled receipts whose item is neither finished nor held. */
export function pendingReservations(
  receipts: ReadonlyMap<string, Record>,
  state: PlanState,
  order: readonly string[],
  prefixes: StatePrefixes,
  held: ReadonlySet<string>,
): Reservation[] {
  const closed = new Set(
    order.filter(
      (id) => held.has(id) || stateKind(state[id]?.fields.state?.value ?? "", prefixes) === "done",
    ),
  );
  return [...receipts]
    .filter(
      ([, record]) =>
        !Object.hasOwn(record, "thread") &&
        !Object.hasOwn(record, "retired") &&
        !closed.has(String(record.item)),
    )
    .map(([request, record]) => ({
      request,
      item: String(record.item),
      step: String(record.step),
    }));
}
