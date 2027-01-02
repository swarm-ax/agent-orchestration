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

function milestoneIssue(label: string, record: Record): string | undefined {
  if (typeof record.report !== "boolean") return `${label}: field report must be a boolean`;
  for (const field of ["event", "before", "changes"]) {
    if (!isObject(record[field])) return `${label}: field ${field} must be an object`;
  }
  return undefined;
}

function recordIssue(key: string, record: unknown): string | undefined {
  if (!receiptKey.test(key)) return `invalid receipt key ${key}`;
  if (!isObject(record)) return `receipt ${key} must be an object`;
  const text = (field: string) => typeof record[field] === "string";
  const item = typeof record.item === "string" && record.item !== "" ? record.item : "<empty>";
  const label = `receipt ${key} for item ${item}`;
  const required = key.startsWith("complete-")
    ? ["item", "step", "state", "target", "thread"]
    : ["item", "step", "state"];
  const missing = required.find((field) => !text(field));
  if (missing !== undefined) return `${label}: field ${missing} must be a string`;
  const badOptional = ["thread", "harness", "run", "repo"].find(
    (field) => Object.hasOwn(record, field) && !text(field),
  );
  if (badOptional !== undefined) return `${label}: field ${badOptional} must be a string`;
  if (key.startsWith("milestone-")) {
    const issue = milestoneIssue(label, record);
    if (issue !== undefined) return issue;
  }
  if (Object.hasOwn(record, "applied") && typeof record.applied !== "boolean")
    return `${label}: field applied must be a boolean`;
  if (
    Object.hasOwn(record, "retired") &&
    record.retired !== "item closed" &&
    record.retired !== "no child found"
  )
    return `${label}: invalid retired value`;
  return undefined;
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
  if (entries === undefined) {
    throw new Error(
      "Invalid dispatch receipts: restore the plan's dispatch receipts before retrying",
    );
  }
  for (const [key, record] of entries) {
    const issue = recordIssue(key, record);
    if (issue !== undefined) {
      throw new Error(
        `Invalid dispatch receipts (${issue}); action: fix the indicated field or remove the invalid receipt and restore the plan's dispatch receipts before retrying`,
      );
    }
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
