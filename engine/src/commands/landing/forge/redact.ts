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
const sub = (pattern: RegExp, text: string, suffix: string): string =>
  text
    .split(pattern)
    .map((piece, index) => (index % 2 === 1 ? piece + suffix : piece))
    .join("");

/** Secret values, URL passwords and token-like prefixes become `<redacted>`. */
export function redactSecretValues(text: string): string {
  const named = sub(URL_PASSWORD, sub(SECRET_KV, text, "=<redacted>"), "<redacted>@");
  return named.split(SECRET_PREFIX).join("<redacted>");
}
