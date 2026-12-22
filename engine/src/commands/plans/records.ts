import { basename } from "node:path";

import { deferNow } from "../shared/result.ts";
import { rstrip, type Plan } from "./plan-file.ts";

const MARKER = "<!-- orch:paused ";
const END = " -->";
const ESCAPES = new Map([
  ['"', '\\"'],
  ["\\", "\\\\"],
  ["\n", "\\n"],
  ["\r", "\\r"],
  ["\t", "\\t"],
  ["\b", "\\b"],
  ["\f", "\\f"],
]);

export type Records = Map<string, string>;

/**
 * `orch_pause._records`: the one `<!-- orch:paused {...} -->` line inside Current state. A broken
 * record makes the oracle raise, so it defers here; a legal one is read into an ordered map.
 */
export function readRecords(plan: Plan): { index: number | undefined; records: Records } {
  const [start, end] = plan.span ?? deferNow("no Current state");
  const found: Array<[number, string]> = [];
  for (let at = start + 1; at < end; at++) {
    const line = rstrip(plan.plain[at] ?? "");
    if (line.startsWith(MARKER)) found.push([at, line]);
  }
  const first = found[0];
  if (first === undefined) return { index: undefined, records: new Map() };
  if (found.length > 1 || !first[1].endsWith(END)) deferNow("invalid pause record");
  let parsed: unknown;
  try {
    parsed = JSON.parse(first[1].slice(MARKER.length, first[1].length - END.length));
  } catch {
    return deferNow("invalid pause record");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    deferNow("invalid pause record");
  const records: Records = new Map();
  for (const [key, reason] of Object.entries(parsed)) {
    const scoped = key === "plan" || key.startsWith("item ") || key.startsWith("ref ");
    if (!scoped || typeof reason !== "string") deferNow("invalid pause record");
    records.set(key, reason);
  }
  return { index: first[0], records };
}

/** `json.dumps(records, ensure_ascii=True)` with `--` written as `\u002d\u002d`. */
function dumpRecords(records: Records): string {
  const quote = (text: string): string => {
    let out = '"';
    for (let at = 0; at < text.length; at++) {
      const char = text[at] ?? "";
      const code = char.charCodeAt(0);
      const plain = code >= 0x20 && code <= 0x7e && char !== '"' && char !== "\\";
      out += plain ? char : (ESCAPES.get(char) ?? "\\u" + code.toString(16).padStart(4, "0"));
    }
    return out + '"';
  };
  const body = [...records].map(([key, reason]) => `${quote(key)}: ${quote(reason)}`);
  return `{${body.join(", ")}}`.replaceAll("--", "\\u002d\\u002d");
}

export const recordLine = (records: Records, eol: string): string =>
  `${MARKER}${dumpRecords(records)}${END}${eol}`;

export const withoutMd = (path: string): string =>
  path.endsWith(".md") ? path.slice(0, -3) : path;

/** `_hold` without the `hold ... until` frame: `plan <slug>` or `item <slug>/<id>`. */
export function scopeOf(path: string, key: string): string {
  if (key.startsWith("ref ")) deferNow("ref scopes print credential-stripped URLs");
  const slug = basename(withoutMd(path));
  const [kind = "", ...rest] = key.split(" ");
  const value = rest.join(" ");
  return `${kind} ${slug}` + (value === "" ? "" : `/${value}`);
}

export const holdOf = (path: string, key: string): string =>
  `hold ${scopeOf(path, key)} until the owner resumes it`;
