import { createHash } from "node:crypto";

import { writeAtomic } from "../board/snapshot.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { pendingRequests, readReceipts } from "./records.ts";
export type Receipt = {
  item: string;
  thread?: string | undefined;
  step: string;
  state: string;
  harness?: string | undefined;
  repo?: string | undefined;
  run?: string | undefined;
  target?: string | undefined;
  event?: Record<string, string> | undefined;
  before?: Record<string, string> | undefined;
  changes?: Record<string, string> | undefined;
  report?: boolean | undefined;
  applied?: boolean | undefined;
  retired?: string | undefined;
};
export type Book = Record<string, Receipt>;

// json.dumps(ensure_ascii=True) escapes both UTF-16 units of an astral character.
function ascii(text: string): string {
  let result = "";
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7e) continue;
    result += text.slice(start, i) + "\\u" + code.toString(16).padStart(4, "0");
    start = i + 1;
  }
  return result + text.slice(start);
}
export const dump = (book: Record<string, unknown>): string =>
  ascii(JSON.stringify(book, null, 2)) + "\n";

export function transition(kind: string, ...parts: (string | string[])[]): string {
  const encode = (list: string[]) => "[" + list.map((v) => JSON.stringify(v)).join(", ") + "]";
  const body = parts.map((v) => (typeof v === "string" ? JSON.stringify(v) : encode(v))).join(", ");
  return (
    kind +
    "-" +
    createHash("sha256")
      .update(ascii("[" + body + "]"))
      .digest("hex")
      .slice(0, 32)
  );
}

const isCanonicalIndexKey = (key: string): boolean => {
  const n = Number(key);
  return Number.isInteger(n) && n >= 0 && n <= 0xfffffffe && String(n) === key;
};

const isStringMap = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.entries(value).every(([k, v]) => !isCanonicalIndexKey(k) && typeof v === "string");

const MILESTONE_FIELDS = ["event", "before", "changes", "report"];

export function receipts(path: string): Book {
  const raw = readReceipts(path);
  pendingRequests(raw);
  // Reject extensions whose numbers or integer keys would change on a JSON round trip.
  const fields = [
    "item",
    "step",
    "state",
    "thread",
    "harness",
    "run",
    "repo",
    "target",
    "applied",
    "retired",
    ...MILESTONE_FIELDS,
  ];
  for (const [key, value] of Object.entries(raw)) {
    const entries = Object.entries(value as Receipt);
    const badMilestone = key.startsWith("milestone-")
      ? !["event", "before", "changes"].every((name) =>
          isStringMap((value as Record<string, unknown>)[name]),
        )
      : entries.some(([k]) => MILESTONE_FIELDS.includes(k));
    if (
      badMilestone ||
      entries.some(([k, v]) => !fields.includes(k) || (k === "target" && typeof v !== "string"))
    )
      deferNow("dispatch receipt needs Python");
  }
  return raw as Book;
}

export function save(
  path: string,
  before: string | undefined,
  after: string[],
  write: () => CommandResult,
): CommandResult {
  const failed = handled(1, [
    "action: use a readable plan file and grant write access for item updates",
  ]);
  try {
    if (before !== undefined && !writeAtomic(path, before)) return failed;
    const result = write();
    if (result.status !== "handled" || result.exitCode !== 0) return result;
    for (const data of after) if (!writeAtomic(path, data)) return failed;
    return result;
  } catch {
    return failed;
  }
}

const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Retire launch/complete dispatch receipts for `items`; only threadless ones count as pending. */
export function retireDispatches(
  path: string,
  items: ReadonlySet<string>,
): { pending: string[]; count: number; commit?: (write: () => CommandResult) => CommandResult } {
  const book = receipts(path);
  const unsettled = new Set<string>();
  let count = 0;
  let dirty = false;
  for (const record of Object.values(book)) {
    if (!items.has(record.item) || record.retired !== undefined) continue;
    record.retired = "item closed";
    dirty = true;
    if (record.thread === undefined) {
      unsettled.add(record.item);
      count++;
    }
  }
  if (!dirty) return { pending: [], count };
  return {
    pending: [...unsettled].sort(byCodePoint),
    count,
    commit: (write: () => CommandResult): CommandResult => {
      const res = write();
      if (res.status !== "handled" || res.exitCode !== 0) return res;
      if (!writeAtomic(`${path}.dispatch.json`, dump(book)))
        return handled(1, ["action: restore read and write access to the plan and its receipts"]);
      return res;
    },
  };
}
