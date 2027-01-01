import { strip } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { pyStrip } from "./types.ts";

// The Markdown reading `orch_plans.py` does for `plan-check`: sections, fenced blocks and the
// Items table. `unfenced` and `stateSpan` read any text as Python's `str` does. The rest takes ASCII
// or the opaque set (the caller defers otherwise).

const heading = pythonRegex(String.raw`^(#{1,6})\s+(.*?)\s*#*\s*$`);
const stateName = pythonRegex(String.raw`^current state(?:\s*\(.*\))?:?$`);
const fence = pythonRegex("^\\s{0,3}(`{3,}|~{3,})");
const separator = pythonRegex("^:?-+:?$");
const lineBreak = pythonRegex(String.raw`\r\n|[\n\r\v\f\x1c-\x1e]`);
const pipe = pythonRegex(String.raw`(?<!\\)((?:\\\\)*)\|`);
const owner = pythonRegex(String.raw`^(?:(no)|yes\s*:\s*(\S.*))$`, "i");
const ownerColumn = pythonRegex(String.raw`\b(?:needs owner)\b`);

export const headingOf = (line: string): { level: number; text: string } | undefined => {
  const found = heading.exec(line);
  return found === null ? undefined : { level: (found[1] ?? "").length, text: found[2] ?? "" };
};

/** `str.splitlines()` for ASCII text. */
export function splitLines(text: string): string[] {
  const lines = text.split(lineBreak);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** The lines with fenced code blocks blanked, so examples in a plan never read as plan data. */
export function unfenced(lines: readonly string[]): string[] {
  const out: string[] = [];
  let open: string | undefined;
  for (const line of lines) {
    const found = fence.exec(line)?.[1];
    const closes =
      open !== undefined &&
      found !== undefined &&
      found[0] === open[0] &&
      found.length >= open.length &&
      strip(strip(line).slice(found.length)) === "";
    if (open !== undefined) {
      if (closes) open = undefined;
      out.push("");
    } else if (found !== undefined) {
      open = found;
      out.push("");
    } else out.push(line);
  }
  return out;
}

/** `[start, end)` of the "Current state" section, heading included. */
export function stateSpan(lines: readonly string[]): [number, number] | undefined {
  for (let at = 0; at < lines.length; at++) {
    const head = headingOf(lines[at] ?? "");
    if (head === undefined || !stateName.test(head.text.toLowerCase())) continue;
    let end = lines.length;
    for (let next = at + 1; next < lines.length; next++) {
      const level = headingOf(lines[next] ?? "")?.level;
      if (level !== undefined && level <= head.level) {
        end = next;
        break;
      }
    }
    return [at, end];
  }
  return undefined;
}

/** A pipe is a delimiter after an even number of backslashes. */
function cells(line: string): string[] {
  const parts = pyStrip(line).split(pipe);
  const texts = parts.filter((_, at) => at % 2 === 0);
  const escapes = parts.filter((_, at) => at % 2 === 1);
  const joined = texts.map((text, at) => pyStrip(text + (escapes[at] ?? "")));
  return parts[0] === "" ? joined.slice(1, joined.length - Number(parts.at(-1) === "")) : joined;
}

/** `_cell_value`: drops a backslash that precedes a backslash or a pipe. */
function unescape(cell: string): string {
  let out = "";
  for (let at = 0; at < cell.length; at++) {
    const next = cell[at + 1] ?? "";
    const escaped = cell[at] === "\\" && (next === "\\" || next === "|");
    out += escaped ? next : (cell[at] ?? "");
    if (escaped) at++;
  }
  return out;
}

/**
 * Whether each row of the first table under "Current state" whose header has a "Needs owner"
 * column needs the owner: `undefined` without such a table, `null` for a row the oracle would
 * warn about (wrong cell count, or an owner cell that is neither "no" nor "yes: <decision>").
 */
export function ownerNeeds(
  lines: readonly string[],
  span: readonly [number, number] | undefined,
): Array<boolean | null> | undefined {
  const [start, end] = span ?? [0, 0];
  for (let at = start; at < end; at++) {
    const head = pyStrip(lines[at] ?? "", false).startsWith("|") ? cells(lines[at] ?? "") : [];
    if (!head.some((col) => col.toLowerCase() === "needs owner")) continue;
    const column = head.findIndex((col) => ownerColumn.test(col.toLowerCase()));
    const rows: Array<boolean | null> = [];
    for (let next = at + 1; next < end; next++) {
      const line = lines[next] ?? "";
      if (!pyStrip(line, false).startsWith("|")) break;
      const parts = cells(line);
      if (next === at + 1 && parts.length > 0 && parts.every((part) => separator.test(part)))
        continue;
      const match = parts.length === head.length ? owner.exec(unescape(parts[column] ?? "")) : null;
      rows.push(match === null ? null : match[1] === undefined);
    }
    return rows;
  }
  return undefined;
}
