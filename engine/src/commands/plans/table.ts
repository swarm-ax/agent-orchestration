import { pyStrip } from "../../commands-plans/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import {
  defaultStatePrefixes,
  fold,
  stateKind as kindOf,
  type StatePrefixes,
} from "../../plan-catalog/states.ts";
import { JsonDecodeError } from "../landing/forge/errors.ts";
import { isDict, pyJsonLoads, type PyJson } from "../landing/forge/py-json.ts";
import { deferNow } from "../shared/result.ts";
import { rstrip, type Plan } from "./plan-file.ts";

// The Items table `orch_plans.py` reads and rewrites, for the plans this port decides: opaque text, an
// explicit ID column and every canonical column already present. Anything that would add a column,
// mint an ID or touch an existing `orch:unblocked` marker defers before a byte is written.

/** `(key, pattern)` in the oracle's order: each header cell goes to the first key that matches it. */
const SOURCES: ReadonlyArray<readonly [string, string]> = [
  ["owner", "needs owner"],
  ["id", "^(?:id|item id)$"],
  ["item", "item|program|work"],
  ["what", "what|change"],
  ["state", "state|status"],
  ["ref", "pr|issue|ref|link"],
  ["note", "^notes?$"],
  ["after", "^(?:after|depends on)$"],
  ["updated", "^(?:updated|updated at)$"],
];
const COLUMNS = SOURCES.map(
  ([key, pattern]) => [key, pythonRegex(String.raw`\b(?:${pattern})\b`)] as const,
);
const REQUIRED = ["owner", "id", "item", "state", "ref", "note", "after", "updated"];
const PIPE = pythonRegex(String.raw`(?<!\\)((?:\\\\)*)\|`);
const SEPARATOR = pythonRegex(String.raw`^:?-+:?\Z`);
const EXTRA_HEADERS = new Map([
  ["threads", "Threads"],
  ["thread_harnesses", "Thread harnesses"],
  ["decisions", "Decisions"],
  ["asked_at", "Asked at"],
  ["rejected_decisions", "Rejected decisions"],
]);
export const OWNER = pythonRegex(String.raw`^(?:(no)|yes\s*:\s*(\S.*))\Z`, "i");
const CLOSED = pythonRegex(String.raw`^<!-- orch:closed [^ ]+ -->\Z`);
const UNBLOCKED = pythonRegex(String.raw`^<!-- orch:unblocked (.+) -->\Z`);
const PLAIN_ID = pythonRegex(String.raw`^[A-Za-z0-9._-]+\Z`);
const TERMINATOR = pythonRegex(String.raw`[\r\n]+\Z`);
const ENDS = pythonRegex(String.raw`[\r\n]\Z`);

/** A plan shape the port leaves to `commands-plans`: its caller answers as before (it defers an existing plan). */
export class Unsupported extends Error {}

export type Row = {
  id: string;
  state: string;
  owner: string;
  note: string;
  cells: string[];
  line: number;
  wide: boolean;
};
export type Layout = {
  start: number;
  end: number;
  head: string[];
  columns: ReadonlyMap<string, number>;
  separator: string[] | undefined;
  rows: Row[];
};
/** The cells a row changes, by column key (`updated` is added by `render`). */
export type Changes = ReadonlyMap<string, string>;
export type RenderOpts = {
  extra?: ReadonlyMap<string, number>;
  addColumns?: readonly string[];
  /** A row `item --new` appends: its cells start empty and take the title, ID, state and owner "no". */
  created?: { row: Row; title: string } | undefined;
  /** The casefolded `board.state_prefixes` (the defaults when absent). */
  folded?: StatePrefixes;
  /** False when the host turns the `orch:unblocked` marker off. */
  unblocks?: boolean;
};

const starts = (line: string | undefined): boolean => pyStrip(line ?? "", false).startsWith("|");

/** `_cells`: a pipe is a delimiter after an even number of backslashes. */
function cells(line: string): string[] {
  const parts = pyStrip(line).split(PIPE);
  const texts = parts.filter((_, at) => at % 2 === 0);
  const escapes = parts.filter((_, at) => at % 2 === 1);
  const joined = texts.map((text, at) => pyStrip(text + (escapes[at] ?? "")));
  return parts[0] === ""
    ? joined.slice(1, joined.length - Number(parts[parts.length - 1] === ""))
    : joined;
}

/** `_cell_value`: drops a backslash that precedes a backslash or a pipe. */
export function unescape(cell: string): string {
  let out = "";
  for (let at = 0; at < cell.length; at++) {
    const next = cell[at + 1] ?? "";
    const escaped = cell[at] === "\\" && (next === "\\" || next === "|");
    out += escaped ? next : (cell[at] ?? "");
    if (escaped) at++;
  }
  return out;
}
const escape = (value: string): string => value.replaceAll("\\", "\\\\").replaceAll("|", "\\|");

const DEFAULT = fold(defaultStatePrefixes);
/** `_state_kind`; `undefined` is a state no group names (`folded`: the casefolded `board.state_prefixes`). */
/** `_unblock_times(plan)[1].get(id)`: what the first `orch:unblocked` marker of Current state holds. */
export function unblockedAt(plan: Plan, { start }: Layout, id: string): PyJson | undefined {
  const [open] = plan.span ?? deferNow("no Current state");
  for (const line of plan.plain.slice(open + 1, start)) {
    const match = UNBLOCKED.exec(rstrip(line));
    if (match === null) continue;
    try {
      const times = pyJsonLoads(match[1] ?? "");
      return isDict(times) ? times.get(id) : undefined;
    } catch (error) {
      if (error instanceof JsonDecodeError) return undefined;
      throw error;
    }
  }
  return undefined;
}

export const stateKind = (state: string, folded: StatePrefixes = DEFAULT): string | undefined =>
  kindOf(state, folded);

const blocked = (state: string, owner: string, folded: StatePrefixes): boolean =>
  ["blocked", "needs-owner"].includes(stateKind(state, folded) ?? "") ||
  OWNER.exec(owner)?.[2] !== undefined;

/** Whether Current state carries an `orch:closed` marker. */
export const isClosed = (plan: Plan): boolean =>
  plan.span !== undefined &&
  plan.plain.slice(plan.span[0] + 1, plan.span[1]).some((line) => CLOSED.test(line));

/** `_items_layout`: the first table under Current state with a "Needs owner" column. */
export function itemsLayout(plan: Plan): Layout | undefined {
  const [from, to] = plan.span ?? [0, 0];
  for (let at = from; at < to; at++) {
    const head = starts(plan.plain[at]) ? cells(plan.plain[at] ?? "") : [];
    if (!head.some((cell) => cell.toLowerCase() === "needs owner")) continue;
    const columns = new Map<string, number>();
    for (const [key, pattern] of COLUMNS) {
      const used = new Set(columns.values());
      const index = head.findIndex((cell, k) => !used.has(k) && pattern.test(cell.toLowerCase()));
      if (index >= 0) columns.set(key, index);
    }
    const rows: Row[] = [];
    let separator: string[] | undefined;
    let next = at + 1;
    for (; next < to && starts(plan.plain[next]); next++) {
      const parts = cells(plan.plain[next] ?? "");
      if (next === at + 1 && parts.length > 0 && parts.every((part) => SEPARATOR.test(part))) {
        separator = parts;
        continue;
      }
      const cell = (key: string): string => unescape(parts[columns.get(key) ?? -1] ?? "");
      const [id, state, owner, note] = ["id", "state", "owner", "note"].map(cell);
      const wide = parts.length === head.length;
      rows.push({
        id: id ?? "",
        state: state ?? "",
        owner: owner ?? "",
        note: note ?? "",
        cells: parts,
        line: next,
        wide,
      });
    }
    return { start: at, end: next, head, columns, separator, rows };
  }
  return undefined;
}

/** Adds the `orch:unblocked` marker to `result` for the rows that stop being blocked. */
function markUnblocked(
  plan: Plan,
  { start, rows }: Layout,
  changed: ReadonlyMap<Row, Changes>,
  stamp: string,
  eol: string,
  folded: StatePrefixes,
  result: string[],
): void {
  const [open] = plan.span ?? deferNow("no Current state");
  const moved = rows.filter((row) => {
    const now = changed.get(row);
    return (
      blocked(row.state, row.owner, folded) &&
      !blocked(now?.get("state") ?? row.state, now?.get("owner") ?? row.owner, folded)
    );
  });
  if (moved.length === 0) return;
  const ids = [...new Set(moved.map((row) => row.id))];
  const marks = plan.plain.slice(open + 1, start).some((line) => UNBLOCKED.test(rstrip(line)));
  if (marks || !ids.every((id) => PLAIN_ID.test(id)))
    throw new Unsupported("an unblock marker needs Python");
  const data = ids.map((id) => `"${id}":"${stamp}"`).join(",");
  result.splice(open + 1, 0, `<!-- orch:unblocked {${data}} -->${eol}`);
}

/**
 * `_render_items` for an unchanged header: the plan's lines with each changed row rebuilt, the
 * `orch:unblocked` marker for rows that stop being blocked and, when `note` is given, the closure
 * marker and note first in Current state.
 */
function buildHead(layout: Layout, opts?: RenderOpts) {
  const columns = new Map<string, number>(layout.columns);
  if (opts?.extra !== undefined) for (const [k, v] of opts.extra) columns.set(k, v);
  const head = [...layout.head];
  for (const k of opts?.addColumns ?? [])
    if (!columns.has(k)) {
      columns.set(k, head.length);
      head.push(EXTRA_HEADERS.get(k) ?? deferNow("unsupported column"));
    }
  return { columns, head, same: head.length === layout.head.length };
}

export function render(
  plan: Plan,
  layout: Layout,
  changed: ReadonlyMap<Row, Changes>,
  stamp: string,
  note?: string,
  opts?: RenderOpts,
): string[] {
  const { start, end, rows } = layout;
  const folded = opts?.folded ?? DEFAULT;
  const [open] = plan.span ?? deferNow("no Current state");
  if (!REQUIRED.every((key) => layout.columns.has(key)))
    throw new Unsupported("the Items table needs more columns");
  const { columns, head, same } = buildHead(layout, opts);
  const eol = plan.lines.map((line) => TERMINATOR.exec(line)?.[0] ?? "").find(Boolean) ?? "\n";
  const table = (parts: readonly string[]): string => `| ${parts.join(" | ")} |${eol}`;
  const valid = layout.separator?.length === layout.head.length;
  const made = opts?.created;
  const body = [...rows, ...(made === undefined ? [] : [made.row])].map((row) => {
    const changes = changed.get(row);
    if (changes === undefined && same) return plan.lines[row.line] ?? "";
    const parts = [...row.cells, ...Array<string>(head.length - row.cells.length).fill("")];
    // A new header makes the oracle write every row's parsed ID back into its cell.
    if (!same) parts[columns.get("id") ?? -1] = row.id;
    if (made?.row === row)
      for (const [key, value] of [
        [columns.has("what") ? "what" : "item", made.title],
        ["id", row.id],
        ["state", row.state],
        ["owner", "no"],
      ] as const)
        parts[columns.get(key) ?? -1] = escape(value);
    if (changes !== undefined)
      for (const [key, value] of [...changes, ["updated", stamp] as const])
        parts[columns.get(key) ?? -1] = escape(value);
    return table(parts);
  });
  const sep = valid ? (layout.separator ?? []) : [];
  const result = [
    ...plan.lines.slice(0, start),
    same ? (plan.lines[start] ?? "") : table(head),
    same && valid
      ? (plan.lines[start + 1] ?? "")
      : table([...sep, ...Array<string>(head.length - sep.length).fill("---")]),
    ...body,
    ...plan.lines.slice(end),
  ];
  if (opts?.unblocks !== false) markUnblocked(plan, layout, changed, stamp, eol, folded, result);
  if (note !== undefined)
    result.splice(
      open + 1,
      0,
      `<!-- orch:closed ${stamp} -->${eol}`,
      `- Closure note: ${note}${eol}`,
    );
  return result.map((text, at) => (at < result.length - 1 && !ENDS.test(text) ? text + eol : text));
}
