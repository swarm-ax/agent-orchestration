// `orch_ledger_fields._clean_note`, for the printable ASCII `commands-ledger/argv.ts` admits: there
// Python's whitespace is the space alone and `\w` and ignore-case agree with Node's.
import { pythonRegex } from "../../parity/regex.ts";
import { redactSecretValues } from "../landing/forge/redact.ts";

const NOTE_MAX = 160;
const PROMPTISH = pythonRegex(
  String.raw`\b(?:system |user |assistant )?prompt\s*[:=].*$|\b(?:system|user|assistant)\s*:\s.*$`,
  "ig",
);
const SECRETISH = pythonRegex(
  String.raw`\b(?:gh[pousr]_|github_pat_|sk-|xox[abpr]-|AKIA)[A-Za-z0-9_-]{8,}|\b[A-Za-z0-9+/_=-]{40,}`,
  "g",
);
const PATHISH = pythonRegex(
  String.raw`(?<![\w.-])(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\.\.?[\\/]|/)[^\s,;'"()<>]*|[^\s,;'"()<>]*\\[^\s,;'"()<>]*`,
  "g",
);

const TRAILING = pythonRegex(String.raw`[\\/]+$`);
const SEPARATOR = pythonRegex(String.raw`[\\/]`);
/** `json.dumps` with `ensure_ascii`, which also escapes DEL. */
const ESCAPED = pythonRegex(String.raw`[\x7f-\uffff]`, "g");

function lastPart(path: string): string {
  const last = path.replace(TRAILING, "").split(SEPARATOR).at(-1) ?? "";
  return last === "" ? "<path>" : last;
}

/** The note as one short line with prompt text, secrets, token-like runs and paths removed. */
export function cleanNote(text: string): { note: string; changed: boolean } {
  const one = text
    .split(" ")
    .filter((word) => word !== "")
    .join(" ");
  const kept = redactSecretValues(one.replace(PROMPTISH, "<prompt redacted>"));
  const out = kept.replace(SECRETISH, "<redacted>").replace(PATHISH, lastPart);
  const note = out.length > NOTE_MAX ? `${out.slice(0, NOTE_MAX - 1)}…` : out;
  return { note, changed: note !== one };
}

/** `json.dumps` of a ledger row: every UTF-16 unit above `~` is escaped. */
export const rowLine = (row: unknown): string =>
  JSON.stringify(row).replace(
    ESCAPED,
    (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
  ) + "\n";
