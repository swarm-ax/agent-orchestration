import { pythonRegex } from "../../parity/regex.ts";
import { trimNoBom } from "../../plan-catalog/queries.ts";
import { JsonDecodeError } from "../landing/forge/errors.ts";
import { isDict, pyJsonLoads } from "../landing/forge/py-json.ts";
import { itemsLayout, OWNER, unescape, type Layout, type Row as TableRow } from "../plans/table.ts";
import { deferNow } from "../selection/types.ts";

const HARNESS = pythonRegex(String.raw`^[a-z0-9][a-z0-9._-]*\Z`);
const EXTRA = [
  ["threads", pythonRegex(String.raw`^threads?\Z`)],
  ["harnesses", pythonRegex(String.raw`^thread harnesses\Z`)],
  ["decisions", pythonRegex(String.raw`^decisions\Z`)],
  ["asked", pythonRegex(String.raw`^asked at\Z`)],
  ["rejected", pythonRegex(String.raw`^rejected decisions\Z`)],
] as const;

export type Row = {
  id: string;
  item: string;
  note?: string;
  state: string;
  ref: string;
  decision: string | null;
  after: string[];
  updated: string;
  needs: boolean | null;
  problem: string;
  group: string;
  readiness: string;
  blockers: string[];
  threads: string[];
  decisions: string;
  asked: string;
  rejected: string;
  decisionsCol: boolean;
  askedCol: boolean;
  /** `thread_harnesses`: the valid tag of each of the row's threads that has one. */
  harnesses: Record<string, string>;
  /** Raw `Thread harnesses` cell kept unparsed in `board` mode until an alert matches. */
  harnessesRaw?: string;
};
export type Use = "board" | "board-json" | "tick" | "backlog";

const list = (value: string): string[] => (value === "" ? [] : value.split(",").map(trimNoBom));

/** `_items_layout`'s thread harnesses: a JSON object's valid tags for the row's own threads. */
export function harnessesOf(raw: string, threads: readonly string[]): Record<string, string> {
  if (raw === "" || threads.length === 0) return {};
  let stored;
  try {
    stored = pyJsonLoads(raw, false, true);
  } catch (error) {
    if (error instanceof JsonDecodeError) return {};
    throw error;
  }
  if (!isDict(stored)) return {};
  const tags = new Map<string, string>();
  for (const tid of threads) {
    const tag = stored.get(tid);
    if (typeof tag === "string" && HARNESS.test(tag)) tags.set(tid, tag);
  }
  return Object.fromEntries(tags);
}

function rowOf(row: TableRow, layout: Layout, columns: ReadonlyMap<string, number>, use: Use): Row {
  const cell = (key: string): string => unescape(row.cells[columns.get(key) ?? -1] ?? "");
  const owned = row.wide ? OWNER.exec(row.owner) : null;
  // The legacy label is captured before assigning an ID. An empty legacy row has no display label.
  const label = row.legacyLabel ?? (cell("item") || row.id);
  const what = cell("what");
  const item = [label, what].filter(Boolean).join(" ");
  if (use === "board-json" && item !== (what || label))
    deferNow("distinct board JSON item title needs Python");
  const threads = list(cell("threads"));
  const rawHarnesses = cell("harnesses");
  return {
    id: row.id,
    item,
    note: row.note,
    state: row.state,
    ref: cell("ref"),
    decision: owned?.[2] ?? null,
    after: list(cell("after")),
    updated: cell("updated"),
    needs: owned === null ? null : owned[1] === undefined,
    problem: row.wide
      ? owned === null
        ? row.owner
        : ""
      : `row has ${row.cells.length} cells, header ${layout.head.length}`,
    group: "",
    readiness: "",
    blockers: [],
    decisions: cell("decisions"),
    asked: cell("asked"),
    rejected: cell("rejected"),
    decisionsCol: columns.has("decisions"),
    askedCol: columns.has("asked"),
    threads,
    harnesses: use === "backlog" || use === "board" ? {} : harnessesOf(rawHarnesses, threads),
    ...(use === "board" && rawHarnesses !== "" ? { harnessesRaw: rawHarnesses } : {}),
  };
}

/** The read-only table layout already implements Python's ordered column claims and legacy IDs. */
export function itemRows(plain: string[], span: [number, number], use: Use): Row[] | undefined {
  const layout = itemsLayout({ plain, span }, true);
  if (layout === undefined) return undefined;
  const columns = new Map(layout.columns);
  const claimed = new Set(columns.values());
  const head = layout.head.map((name) => name.toLowerCase());
  for (const [key, pattern] of EXTRA) {
    const at = head.findIndex((name, index) => !claimed.has(index) && pattern.test(name));
    if (at >= 0) {
      columns.set(key, at);
      claimed.add(at);
    }
  }
  return layout.rows.map((row) => rowOf(row, layout, columns, use));
}
