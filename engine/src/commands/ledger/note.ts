// `orch_ledger_fields._clean_note` for printable text in the host's opaque set. Space is
// the only whitespace, the regex word and case rules agree, and BMP characters take one unit.
import { pythonRegex } from "../../parity/regex.ts";
import { shown } from "../../supervision/text.ts";
import { redactSecretValues } from "../landing/forge/redact.ts";

/** _shown limits the message only. Ledger keys always retain the full name. */
export const shownRepo = (name: string): string => shown(name, 80);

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

export { rowLine } from "../../core/json-ascii.ts";
