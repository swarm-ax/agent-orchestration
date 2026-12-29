import { resolve } from "node:path";

import { readBounded, textOf } from "../commands/ops/files.ts";
import { splitLines, strip } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { readStdin } from "../stdin-handover.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

/** Python accepts 16 MiB; a longer report is its to read. */
const REPORT_BYTES = 256 * 1024;
const STATUS = pythonRegex(String.raw`^STATUS: (DONE|BLOCKED|INCOMPLETE|ESCALATE)(?:\s+.*)?\Z`);
export function readReport(env: LedgerEnv, path: string): string {
  if (path.startsWith("~")) deferNow("report from stdin or home");
  const text =
    path === "-"
      ? (readStdin(16 * 1024 * 1024) ?? deferNow("report from stdin or home")).toString("utf8")
      : (textOf(readBounded(resolve(env.cwd, path), REPORT_BYTES), REPORT_BYTES) ??
        deferNow("report present but not a small UTF-8 file"));
  return text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

// Prefix object keys to preserve insertion order for integer-like keys. Keep JSON's last value
// for duplicate keys, and accept Python's non-finite constants without turning them into text.
const jsonTokens = pythonRegex(
  String.raw`"(?:[^"\\]|\\(?:.|\n))*"([ \r\n\t]*:)?|-?Infinity|NaN|[-0-9][0-9.eE+-]*`,
  "g",
);
const integer = pythonRegex(String.raw`^-?[0-9]+\Z`);

export function reportTexts(raw: string): { texts: string[]; adapter: boolean } {
  const body = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  let payload: unknown;
  try {
    payload = JSON.parse(
      body.replaceAll(jsonTokens, (token: string, colon: string | undefined) => {
        if (token.startsWith('"')) return colon === undefined ? token : '"_' + token.slice(1);
        if (["NaN", "Infinity", "-Infinity"].includes(token)) return "null";
        if (token.length > 4300 && integer.test(token) && token.replace("-", "").length > 4300)
          throw new SyntaxError("integer exceeds Python's JSON limit");
        return token;
      }),
    );
  } catch {
    return { texts: [body], adapter: false };
  }
  const texts: string[] = [];
  const pending = [payload];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "string") texts.push(value);
    if (value !== null && typeof value === "object")
      for (const child of Object.values(value).reverse()) pending.push(child);
  }
  return { texts, adapter: true };
}

export function reportStatus(texts: readonly string[]): [string, number] {
  for (const text of texts) {
    const body = text.startsWith("\uFEFF") ? text.slice(1) : text;
    const lines = splitLines(body).map(strip);
    const first = lines.findIndex((line) => line !== "");
    const declared = STATUS.exec(lines[first] ?? "")?.[1];
    if (declared !== undefined) return [declared.toLowerCase(), first + 1];
  }
  return ["", 1];
}
