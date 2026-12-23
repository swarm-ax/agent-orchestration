import { pythonRegex } from "../../parity/regex.ts";
import { shown } from "./item-meta.ts";

// `orch_item_handoff._handoff_text`: the redactions applied to every plan line a handoff or a ready
// queue prints. Each pattern is the oracle's, applied in its order; plan text is ASCII or admitted
// opaque text, which is all printable.
const QUOTES = String.raw`[\"'*` + "`" + String.raw`]*`;
const VALUE = String.raw`(?:"[^"]*"|'[^']*'|\S+)`;
const PEM = pythonRegex(
  String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(?:-----END [A-Z ]*PRIVATE KEY-----|\Z)`,
  "gs",
);
const SECRET_FIELD = pythonRegex(
  String.raw`\b(?:[\w.-]*(?:api[ _-]*key|(?:access|private)[ _-]*key|password|passwd|pwd|secret|token|credential|cookie|session)` +
    String.raw`[\w.-]*|(?:[\w.-]+[._-])?auth|pass)${QUOTES}\s*[:=]\s*\S.*$`,
  "ig",
);
const AUTH_HEADER = pythonRegex(
  String.raw`^\s*${QUOTES}authorization${QUOTES}\s*[:=].*$|\bauthorization\s*:\s*Basic\s+\S+`,
  "ig",
);
const PASSWORD_OPTION = pythonRegex(
  String.raw`(?<![\w-])(--?(?:password|passwd|pwd)[ \t]+(?:-p[ \t]+)?)${VALUE}(?:([ \t]+-p[ \t]+)${VALUE})?`,
  "ig",
);
const PASSWORD_WORD = pythonRegex(
  String.raw`\b(password|passwd|pwd)([ \t]+)(?:"[^"]*"|'[^']*'|(?=\S*(?:\d|[^\w\s-]))\S+)`,
  "ig",
);
const CREDENTIAL_URL = pythonRegex(String.raw`(?<=://)[^\s/@]+@`, "g");
const BEARER = pythonRegex(String.raw`\bBearer\s+\S+`, "ig");
const TOKEN = pythonRegex(
  String.raw`\b(?:AIza[A-Za-z0-9_-]{35}|(?:glpat-|xapp-)[A-Za-z0-9_-]+|(?:https?://)?hooks\.slack\.com/services/[^\s<>]+)`,
  "g",
);
const SECRETISH = pythonRegex(
  String.raw`\b(?:gh[pousr]_|github_pat_|sk-|xox[abpr]-|AKIA)[A-Za-z0-9_-]{8,}|\b[A-Za-z0-9+/_=-]{40,}`,
  "g",
);
const REDACTED = "<redacted>";

/** Removes the PEM blocks only (a handoff redacts the whole Current state this way before parsing). */
export const withoutPem = (text: string): string => text.replace(PEM, REDACTED);

/** `_handoff_text(value, limit)`: redacted, printable characters only, cut to `limit` characters. */
export function handoffText(value: string, limit = 155): string {
  let text = withoutPem(value)
    .replace(SECRET_FIELD, REDACTED)
    .replace(AUTH_HEADER, REDACTED)
    .replace(PASSWORD_OPTION, (_all, head: string, tail: string | undefined) =>
      tail === undefined ? `${head}${REDACTED}` : `${head}${REDACTED}${tail}${REDACTED}`,
    )
    .replace(PASSWORD_WORD, `$1$2${REDACTED}`)
    .replace(CREDENTIAL_URL, `${REDACTED}@`)
    .replace(BEARER, `Bearer ${REDACTED}`)
    .replace(TOKEN, REDACTED)
    .replace(SECRETISH, REDACTED);
  text = text
    .split("")
    .filter((ch) => (ch >= " " && ch <= "~") || ch >= "\u00a1")
    .join("");
  return shown(text, limit);
}
