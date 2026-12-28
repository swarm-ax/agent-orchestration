import { pythonRegex } from "../../parity/regex.ts";
import type { Field } from "./policy-fields.ts";
import { deferNow } from "./types.ts";

const re = (source: string) => pythonRegex(source);
const edges = re(String.raw`^\s+|(?<!\s)\s+$`);
const strip = (text: string) => text.split(edges).join("");
const link = re(String.raw`!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)`);

function balancedNote(note: string): boolean {
  if (!note.startsWith("(") || !note.endsWith(")")) return false;
  let depth = 0;
  for (const char of note.slice(1, -1)) {
    depth += char === "(" ? 1 : char === ")" ? -1 : 0;
    if (depth < 0) return false;
  }
  return depth === 0;
}

/** Models without a catalog: diagnostics and links remain Python's responsibility. */
export function models(items: string[]): Field {
  const compact: string[] = [];
  const full: string[] = [];
  for (const item of items) {
    const match = re(String.raw`^(.*?)\s*(?:→|->)\s*(.+)$`).exec(item);
    const task = strip(match?.[1] ?? "");
    const rhs = strip(match?.[2] ?? "");
    const family = re(String.raw`^family:([A-Za-z0-9_-]+)(?:\s*(.*))?$`).exec(rhs);
    if (!task || !family || link.test(item)) deferNow("Models diagnostics or links");
    const note = strip(family[2] ?? "");
    if (note && !balancedNote(note)) deferNow("Models note");
    const rendered = `${task} → family:${family[1]?.toLowerCase()}`;
    compact.push(rendered);
    const inner = note ? strip(note.slice(1, -1)) : "";
    full.push(rendered + (inner ? ` (${inner})` : ""));
  }
  return { errors: [], list: [compact, full] };
}
