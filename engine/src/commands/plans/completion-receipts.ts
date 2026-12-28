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
  ];
  for (const value of Object.values(raw))
    if (
      Object.entries(value as Receipt).some(
        ([k, v]) => !fields.includes(k) || (k === "target" && typeof v !== "string"),
      )
    )
      deferNow("dispatch receipt needs Python");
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

/** Retire unsettled launch/complete dispatch receipts for `items`, matching `_retire_item_dispatches`. */
export function retireDispatches(
  path: string,
  items: ReadonlySet<string>,
): { pending: string[]; commit?: (write: () => CommandResult) => CommandResult } {
  const book = receipts(path);
  const unsettled = new Set<string>();
  const entries: Array<[string, Receipt]> = [];
  for (const [key, record] of Object.entries(book)) {
    if (items.has(record.item) && record.thread === undefined && record.retired === undefined) {
      unsettled.add(record.item);
      entries.push([
        key,
        {
          item: record.item,
          thread: record.thread,
          step: record.step,
          state: record.state,
          harness: record.harness,
          repo: record.repo,
          run: record.run,
          target: record.target,
          applied: record.applied,
          retired: "item closed",
        },
      ]);
    } else {
      entries.push([key, record]);
    }
  }
  if (unsettled.size === 0) return { pending: [] };
  const nextBook: Book = Object.fromEntries(entries);
  return {
    pending: [...unsettled].sort(byCodePoint),
    commit: (write: () => CommandResult): CommandResult => {
      const res = write();
      if (res.status !== "handled" || res.exitCode !== 0) return res;
      if (!writeAtomic(`${path}.dispatch.json`, dump(nextBook)))
        return handled(1, ["action: restore read and write access to the plan and its receipts"]);
      return res;
    },
  };
}
