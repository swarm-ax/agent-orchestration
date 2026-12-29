import { stateSpan, unfenced } from "../../commands-plans/plan-table.ts";
import type { PlansEnv as PlansBase } from "../../commands-plans/types.ts";
import { isOpaqueText, opaqueText } from "../../host/text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { planRepoText } from "./plan-fields.ts";
import type { Plan } from "./plan-file.ts";
import { itemsLayout, unescape } from "./table.ts";

export type { PlansBase };

/** `readlines()` of text read with `newline=""`: a line ends at `\n`, `\r` or `\r\n` and keeps it. */
function splitLines(text: string): string[] {
  const lines: string[] = [];
  let from = 0;
  for (let at = 0; at < text.length; at++) {
    if (text[at] !== "\n" && text[at] !== "\r") continue;
    if (text[at] === "\r" && text[at + 1] === "\n") at++;
    lines.push(text.slice(from, at + 1));
    from = at + 1;
  }
  return from < text.length ? [...lines, text.slice(from)] : lines;
}

/** `line.rstrip("\r\n")`. */
function withoutEnd(line: string): string {
  let end = line.length;
  while (end > 0 && (line[end - 1] === "\n" || line[end - 1] === "\r")) end--;
  return line.slice(0, end);
}

export function planOf(text: string): Pick<Plan, "lines" | "plain" | "span"> {
  const lines = splitLines(text);
  const plain = unfenced(lines.map(withoutEnd));
  return { lines, plain, span: stateSpan(plain) };
}

// Characters outside the admitted text that change no row search: emoji, math and other symbols
// are neither word, space nor digit to either reader; other numbers, BMP decimal digits, BMP
// caseless letters assigned up to Unicode 13 (matching UNREAD's cutoff) and astral letters are
// word characters only.
const SYMBOL = pythonRegex(String.raw`[\p{So}\ufe0f]|(?=\p{Sm})[\u0080-\uFFFF]`, "gu");
const BMP_LO_AFTER_13 = String.raw`[\u0295\u0870-\u088f\u08b5\u08c8\u0c5c\u0c5d\u0cdc\u0cdd\u170d\u171f\u1b4c\u9ffd-\u9fff]`;
const WORD = pythonRegex(
  String.raw`\p{No}|(?=[\p{Lo}\p{Nd}])(?!${BMP_LO_AFTER_13})[\u0080-\uFFFF]|(?=\p{L})[\u{10000}-\u{10FFFF}]`,
  "gu",
);

/**
 * A plan only searched for rows, never printed or written. It is parsed as written, so no line
 * changes shape and no cell changes value; those characters are only set aside to admit the rest.
 */
export function scanPlanBody(text: string): ReturnType<typeof planOf> {
  opaqueText(Buffer.from(text.replace(SYMBOL, "~").replace(WORD, "_"), "utf8"), "plan");
  return planOf(text);
}

/** Owner decisions depend on word boundaries in states and refs. Node can classify
 * letters and numbers as words before the Python host knows those code points. */
export function requireDecisionText(text: string): void {
  opaqueText(Buffer.from(text.replace(SYMBOL, "~"), "utf8"), "plan");
}

// Letters and numbers cannot delimit Markdown rows, headings or fences. Their
// Unicode rules matter when we interpret a column name, state, owner or forge ref.
const ALNUM = pythonRegex(String.raw`[\p{L}\p{N}]`, "gu");

function requireForgeDecisionFields(plan: ReturnType<typeof planOf>): void {
  const layout = itemsLayout(plan);
  if (!layout) return;
  requireDecisionText(layout.head.join("|"));
  requireDecisionText(planRepoText(plan) ?? "");
  const ref = layout.columns.get("ref") ?? -1;
  for (const row of layout.rows) {
    if (!row.wide) continue;
    requireDecisionText(row.owner + "|" + row.state + "|" + unescape(row.cells[ref] ?? ""));
  }
}

export function scanPlanText(
  text: string,
  literal?: boolean,
): Pick<Plan, "lines" | "plain" | "span"> {
  const structure = text.replace(SYMBOL, "~");
  if (literal !== true && isOpaqueText(structure)) return planOf(text);
  requireDecisionText(literal === undefined ? text : structure.replace(ALNUM, "_"));
  const plan = planOf(text);
  // Literal selection checks the header and matching cells at the call site.
  if (literal === false) requireForgeDecisionFields(plan);
  return plan;
}
