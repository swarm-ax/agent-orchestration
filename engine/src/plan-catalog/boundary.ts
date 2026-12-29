import { pythonRegex } from "../parity/regex.ts";
import { scalarColumns } from "./crdt.ts";
import type { Scalar } from "./crdt.ts";
import { trimNoBom } from "./queries.ts";

const fenceLine = pythonRegex("^ {0,3}(`{3,}|~{3,})(.*)$");
const pyFenceLine = pythonRegex("^\\s{0,3}(`{3,}|~{3,})(.*)$", "u");
const pyPlanHeading = pythonRegex(String.raw`^(#{1,6})\s+(.*?)\s*#*\s*$`, "u");
const pyCurrentTitle = pythonRegex(String.raw`^current state(?:\s*\(.*\))?:?\Z`, "u");
const cellEscape = pythonRegex(String.raw`\\([\\|])`);
const legacyTitle = pythonRegex("^(?:what|change)$", "i");
export const currentHeading = pythonRegex(
  String.raw`^ {0,3}##[ 	]+Current state(?:\s*\([^)]*\))?:?(?:[ 	]+#+)?[ 	]*$`,
  "i",
);
const sectionHeading = pythonRegex(String.raw`^ {0,3}#{1,2}[ 	]`);
const markerPrefix = pythonRegex(String.raw`<!--\s*orch:items\b`);
export const itemId = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*\Z`);
const separatorCell = pythonRegex("^:?-+:?$");

export const startMarker = "<!-- orch:items:start -->";
export const endMarker = "<!-- orch:items:end -->";
export const special = {
  threads: "Threads",
  harnesses: "Thread harnesses",
  rejected: "Rejected decisions",
};
export type Key = Scalar | keyof typeof special | "id";
export type Column = { raw: string; name: string; key?: Key };
type Line = { text: string; offset: number; eol: string };
export type Table = {
  source: string;
  start: number;
  end: number;
  eol: string;
  columns: Column[];
  separator: string[];
  rows: Map<string, string[]>;
  /** A lenient read only: rows skipped because their width differs from the header. */
  skipped?: number;
};

export function fail(reason: string): never {
  throw new Error(`Invalid Items table: ${reason}`);
}

function linesOf(source: string): Line[] {
  let offset = 0;
  const parts = source.split("\n");
  return parts.map((part, i) => {
    const newline = i < parts.length - 1;
    const eol = newline ? (part.endsWith("\r") ? "\r\n" : "\n") : "";
    const line = { text: eol === "\r\n" ? part.slice(0, -1) : part, offset, eol };
    offset += part.length + Number(newline);
    return line;
  });
}

/** Universal newlines matching Python `open(..., newline="").readlines()` (\n, \r\n, \r). */
export function pyLinesOf(source: string): Line[] {
  const out: Line[] = [];
  let start = 0;
  for (let i = 0; i < source.length; i += 1) {
    const code = source.charCodeAt(i);
    if (code !== 0x0a && code !== 0x0d) continue;
    const crlf = code === 0x0d && source.charCodeAt(i + 1) === 0x0a;
    const eol = crlf ? "\r\n" : (source[i] ?? "");
    out.push({ text: source.slice(start, i), offset: start, eol });
    if (crlf) i += 1;
    start = i + 1;
  }
  if (start < source.length || source.length === 0) {
    out.push({ text: source.slice(start), offset: start, eol: "" });
  }
  return out;
}

const stripText = (raw: string, py: boolean): string => (py ? trimNoBom(raw) : raw.trim());
const decodeWith = (raw: string, py: boolean): string =>
  stripText(raw, py).split(cellEscape).join("");

function visibleLines(lines: Line[], py = false): string[] {
  const re = py ? pyFenceLine : fenceLine;
  let fence = "";
  return lines.map(({ text }) => {
    const marker = re.exec(text);
    const token = marker?.[1] ?? "";
    if (fence) {
      const closes = py
        ? token !== "" &&
          token[0] === fence[0] &&
          token.length >= fence.length &&
          trimNoBom(trimNoBom(text).slice(token.length)) === ""
        : token.startsWith(fence) && (marker?.[2]?.trim() ?? "") === "";
      if (closes) fence = "";
      return "";
    }
    if (!marker) return text;
    fence = token;
    return "";
  });
}

export function visiblePlanLines(source: string): string[] {
  return visibleLines(linesOf(source));
}

function cellsWith(text: string, py: boolean): string[] {
  const row = stripText(text, py);
  if (!row.startsWith("|") || !row.endsWith("|")) return [];
  const parts: string[] = [];
  let start = 1;
  let escaped = false;
  for (let i = start; i < row.length; i += 1) {
    const ch = row[i];
    if (ch === "|" && !escaped) {
      parts.push(row.slice(start, i));
      start = i + 1;
    }
    escaped = ch === "\\" && !escaped;
  }
  return start === row.length ? parts : [];
}

export function cells(text: string): string[] {
  return cellsWith(text, false);
}

export function decode(raw: string): string {
  return decodeWith(raw, false);
}

export const names = new Map<string, Key>([
  ...Object.entries({ ...scalarColumns, ...special, id: "ID" }).map(
    ([key, value]) => [value.toLowerCase(), key as Key] as const,
  ),
  ["item id", "id"],
  ["status", "state"],
  ["ref", "prIssue"],
  ["pr", "prIssue"],
  ["issue", "prIssue"],
  ["notes", "note"],
  ["depends on", "after"],
  ["updated at", "updated"],
  ["thread", "threads"],
]);

function header(text: string, py: boolean): Column[] {
  const rawCells = cellsWith(text, py);
  const labels = rawCells.map((raw) => decodeWith(raw, py));
  const legacy =
    !labels.some((name) => names.get(name.toLowerCase()) === "id") &&
    labels.some((name) => legacyTitle.test(name));
  return rawCells.map((raw, i): Column => {
    const name = labels[i] ?? "";
    let key = names.get(name.toLowerCase());
    if (legacy && key === "item") key = "id";
    if (legacy && legacyTitle.test(name)) key = "item";
    return key === undefined ? { raw, name } : { raw, name, key };
  });
}

function pySection(visible: string[]): [number, number] | undefined {
  let first: [number, number] | undefined;
  let firstLevel = 0;
  let count = 0;
  for (let i = 0; i < visible.length; i += 1) {
    const match = pyPlanHeading.exec(visible[i] ?? "");
    if (match === null) continue;
    if (!pyCurrentTitle.test((match[2] ?? "").toLowerCase())) continue;
    count += 1;
    if (first !== undefined) continue;
    const level = (match[1] ?? "").length;
    firstLevel = level;
    let end = visible.length;
    for (let j = i + 1; j < visible.length; j += 1) {
      const next = pyPlanHeading.exec(visible[j] ?? "");
      if (next !== null && (next[1] ?? "").length <= level) {
        end = j;
        break;
      }
    }
    first = [i, end];
  }
  if (count > 1) fail("multiple Current state sections");
  return firstLevel === 2 ? first : undefined;
}

function section(visible: string[]): [number, number] | undefined {
  const headings = visible.flatMap((line, i) => (currentHeading.test(line) ? [i] : []));
  if (headings.length > 1) fail("multiple Current state sections");
  const start = headings[0];
  if (start === undefined) return undefined;
  const end = visible.findIndex((line, i) => i > start && sectionHeading.test(line));
  return [start, end === -1 ? visible.length : end];
}

function candidates(visible: string[], start: number, end: number, py: boolean): number[] {
  const found: number[] = [];
  let firstNeedsOwner = -1;
  for (let i = start + 1; i < end; i += 1) {
    const line = visible[i] ?? "";
    if (py && firstNeedsOwner === -1 && stripText(line, true).startsWith("|")) {
      const closed = cellsWith(line, true);
      const raw = closed.length > 0 ? closed : cellsWith(`${stripText(line, true)} |`, true);
      const row = raw.map((cell) => decodeWith(cell, true).toLowerCase());
      if (row.some((cell) => cell === "needs owner")) firstNeedsOwner = i;
    }
    if (stripText(visible[i - 1] ?? "", py).startsWith("|")) continue;
    const columns = header(line, py);
    if (columns.some(({ key }) => key === "id") && columns.some(({ key }) => key === "state"))
      found.push(i);
  }
  if (py && firstNeedsOwner !== -1 && (found.length === 0 || firstNeedsOwner < (found[0] ?? 0))) {
    fail("first table with Needs owner is not an Items table");
  }
  return found;
}

function markers(visible: string[], py: boolean): { starts: number[]; ends: number[] } {
  const starts: number[] = [];
  const ends: number[] = [];
  for (const [i, line] of visible.entries()) {
    if (!markerPrefix.test(line)) continue;
    const trimmed = stripText(line, py);
    if (trimmed === startMarker) starts.push(i);
    else if (trimmed === endMarker) ends.push(i);
    else fail("malformed marker");
  }
  return { starts, ends };
}

function readRows(
  visible: string[],
  first: number,
  end: number,
  columns: Column[],
  py: boolean,
): Map<string, string[]> {
  const rows = new Map<string, string[]>();
  const idIndex = columns.findIndex(({ key }) => key === "id");
  for (const line of visible.slice(first, end)) {
    const row = cellsWith(line, py);
    if (row.length !== columns.length) fail("row width differs from header");
    const id = decodeWith(row[idIndex] ?? "", py);
    if (!itemId.test(id)) fail(`invalid item ID ${JSON.stringify(id)}`);
    if (rows.has(id)) fail(`duplicate item ID ${id}`);
    rows.set(id, row);
  }
  return rows;
}

// Python `_items_layout` reading: a ragged or invalid row is skipped (ragged ones are counted), and
// an ID used by more than one row is dropped with all its rows, as `_active_conversation_items` does.
function readLenientRows(
  visible: string[],
  first: number,
  end: number,
  columns: Column[],
  py: boolean,
) {
  const rows = new Map<string, string[]>();
  const counts = new Map<string, number>();
  const idIndex = columns.findIndex(({ key }) => key === "id");
  let skipped = 0;
  for (const line of visible.slice(first, end)) {
    const row = cellsWith(line, py);
    const id = decodeWith(row[idIndex] ?? "", py);
    counts.set(id, (counts.get(id) ?? 0) + 1);
    if (row.length !== columns.length) skipped += 1;
    else if (itemId.test(id) && !rows.has(id)) rows.set(id, row);
  }
  for (const [id, count] of Array.from(counts)) if (count > 1) rows.delete(id);
  return { rows, skipped };
}

function readLayout(visible: string[], top: number, sectionEnd: number, py: boolean) {
  const columns = header(visible[top] ?? "", py);
  const keys = columns.map(({ name, key }) => key ?? `custom:${name}`);
  if (columns.some(({ name }) => !name) || new Set(keys).size !== keys.length)
    fail("ambiguous column headers");
  const separator = cellsWith(visible[top + 1] ?? "", py);
  if (
    separator.length !== columns.length ||
    !separator.every((cell) => separatorCell.test(stripText(cell, py)))
  )
    fail("invalid separator");
  let bottom = top + 2;
  while (bottom < sectionEnd && stripText(visible[bottom] ?? "", py).startsWith("|")) bottom += 1;
  return { columns, separator, bottom };
}

function validateBounds(
  starts: number[],
  ends: number[],
  top: number,
  bottom: number,
  span: [number, number],
): boolean {
  const marked = starts.length + ends.length > 0;
  if (
    marked &&
    (starts.length !== 1 ||
      ends.length !== 1 ||
      starts[0] !== top - 1 ||
      ends[0] !== bottom ||
      top - 1 <= span[0] ||
      bottom >= span[1])
  )
    fail("markers must wrap only the Items table inside Current state");
  return marked;
}

function parseTableWith(bytes: Buffer, lenient: boolean, py: boolean): Table | undefined {
  const source = bytes.toString("utf8");
  if (!Buffer.from(source).equals(bytes)) fail("invalid UTF-8");
  const lines = py ? pyLinesOf(source) : linesOf(source);
  const visible = visibleLines(lines, py);
  const { starts, ends } = markers(visible, py);
  const span = py ? pySection(visible) : section(visible);
  const found = span ? candidates(visible, span[0], span[1], py) : [];
  if (found.length > 1) fail("multiple Items tables");
  const top = found[0];
  if (top === undefined && starts.length + ends.length === 0) return undefined;
  if (top === undefined || !span) fail("markers require an Items table inside Current state");
  const { columns, separator, bottom } = readLayout(visible, top, span[1], py);
  const marked = validateBounds(starts, ends, top, bottom, span);
  return {
    source,
    start: lines[marked ? top - 1 : top]?.offset ?? fail("missing table start"),
    end: lines[marked ? bottom + 1 : bottom]?.offset ?? source.length,
    eol: lines[top]?.eol ?? fail("missing header"),
    columns,
    separator,
    ...(lenient
      ? readLenientRows(visible, top + 2, bottom, columns, py)
      : { rows: readRows(visible, top + 2, bottom, columns, py) }),
  };
}

/** `lenient` skips bad rows instead of failing, for read-only callers such as the local tick. */
export function parseTable(bytes: Buffer, lenient = false): Table | undefined {
  return parseTableWith(bytes, lenient, false);
}

/** Lenient table reader using Python `splitlines()` and `str.strip()` semantics throughout. */
export function parseReadinessTable(bytes: Buffer): Table | undefined {
  return parseTableWith(bytes, true, true);
}
