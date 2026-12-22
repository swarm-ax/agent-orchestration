// `orch_ledger_fields.redact_secret_values`, the redaction an executable adapter's failure text
// gets. It runs on `forgeMessage` output, which holds no text Python's case or `\w` tables decide.
import { pythonRegex } from "../../../parity/regex.ts";

const SECRET_KV = pythonRegex(
  String.raw`\b([\w.-]*(?:pass(?:word|wd)?|pwd|secret|token|api[_-]?key|credential|auth|cookie|session)[\w.-]*)["']?\s*[:=]\s*(?:(?:bearer|token|basic)\s+)?(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|\S+)`,
  "i",
);
const SECRET_PREFIX = pythonRegex(
  String.raw`\b(?:gh[pousr]_|github_pat_|sk-|xox[abpr]-|AKIA)[A-Za-z0-9_-]{8,}`,
);
const URL_PASSWORD = pythonRegex(String.raw`(://[^/\s:@]+:)[^@\s/]+@`);

/** `pattern.sub(rf"\1{suffix}", text)` for a pattern with one group that always takes part: `split`
 * scans the whole text as `re.sub` does and keeps the group between the pieces. */
function sub(pattern: RegExp, text: string, suffix: string): string {
  const pieces = text.split(pattern);
  for (let at = 1; at < pieces.length; at += 2) pieces[at] += suffix;
  return pieces.join("");
}

/** Secret values, URL passwords and token-like prefixes become `<redacted>`. */
export function redactSecretValues(text: string): string {
  const named = sub(URL_PASSWORD, sub(SECRET_KV, text, "=<redacted>"), "<redacted>@");
  return named.split(SECRET_PREFIX).join("<redacted>");
}

/** `forgeMessage`'s cut for this redaction: `redactSecretValues(head + " " + rest)`, `rest` starting
 * with `next`, starts with `redactSecretValues(head)` unless a `SECRET_KV` match runs across the
 * space (a key or quote before `:` or `=`, a `:` or `=` before a value, a value that reaches the
 * space); the other patterns hold no space. */
export const secretCut = (head: string, next: string): boolean => {
  const tail = head.split(SECRET_KV).at(-1);
  return !":=".includes(next) && !":=".includes(head.slice(-1)) && tail !== "" && tail !== "\\";
};
