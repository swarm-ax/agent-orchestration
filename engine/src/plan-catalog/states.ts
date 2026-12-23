import { pythonRegex } from "../parity/regex.ts";

export type StatePrefixes = Readonly<Record<string, readonly string[]>>;

/** Python's `_BOARD_PREFIXES`; a configured group replaces its default list. */
export const defaultStatePrefixes: StatePrefixes = {
  "needs-owner": ["needs owner", "needs-owner", "owner decision"],
  "in-progress": ["in progress", "in-progress", "running", "review", "implementing", "queued"],
  pending: [
    "pending",
    "open",
    "opened",
    "backlog",
    "not started",
    "scheduled",
    "observing",
    "waiting",
    "ready",
  ],
  done: [
    "done",
    "closed",
    "complete",
    "completed",
    "landed",
    "merged",
    "cancelled",
    "canceled",
    "aborted",
  ],
  blocked: ["blocked", "failed", "held", "quota"],
};

const whitespace = pythonRegex(String.raw`\s+`, "u");
const alnum = pythonRegex(String.raw`^[\p{L}\p{N}]$`, "u");
const cherokee = pythonRegex(String.raw`^[\u13a0-\u13ff\uab70-\uabbf]$`, "u");

function foldChar(ch: string): string {
  if (ch === "ı") return ch;
  if (cherokee.test(ch)) return ch.toUpperCase();
  return ch.toUpperCase().toLowerCase().replaceAll("ß", "ss");
}

/** Python `text.casefold()`, folding one code point at a time (no final-sigma context). */
export function casefold(text: string): string {
  let folded = "";
  for (const ch of text) folded += foldChar(ch);
  return folded;
}

/** Python `" ".join(text.casefold().split())`. */
function foldState(text: string): string {
  return casefold(text)
    .split(whitespace)
    .filter((part) => part !== "")
    .join(" ");
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

/** Read `data.state_prefixes` (or `state_prefixes_folded`) from `orch.py item <plan> ready --json`, or a bare map. */
export function parseStatePrefixes(json: string | undefined): StatePrefixes {
  if (json === undefined) return fold(defaultStatePrefixes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new RangeError("--state-prefixes-json must be valid JSON");
  }
  const record = (value: unknown): Record<string, unknown> | undefined =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  const root = record(parsed);
  const data = record(root?.data) ?? root;
  const groups = record(data?.state_prefixes) ?? record(data?.state_prefixes_folded) ?? data;
  const entries = Object.entries(groups ?? {});
  if (groups === undefined || entries.some(([, list]) => !isStringList(list))) {
    throw new RangeError("--state-prefixes-json must map each state group to a list of strings");
  }
  return fold({ ...defaultStatePrefixes, ...(groups as Record<string, string[]>) });
}

export function fold(prefixes: StatePrefixes): StatePrefixes {
  return Object.fromEntries(
    Object.entries(prefixes).map(([kind, list]) => [kind, list.map(foldState)]),
  );
}

/** Python `_state_kind`: the longest matching prefix, then the greater group name, wins; `dropped` is always done. */
export function stateKind(state: string, folded: StatePrefixes): string | undefined {
  const text = foldState(state);
  if (text === "dropped") return "done";
  let best: { length: number; kind: string } | undefined;
  for (const [kind, list] of Object.entries(folded)) {
    for (const prefix of list) {
      const next = text.slice(prefix.length);
      if (!text.startsWith(prefix) || (next !== "" && alnum.test(Array.from(next)[0] ?? "")))
        continue;
      const length = Array.from(prefix).length;
      if (
        best === undefined ||
        length > best.length ||
        (length === best.length && kind > best.kind)
      )
        best = { length, kind };
    }
  }
  return best?.kind;
}
