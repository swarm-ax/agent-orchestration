import { resolve } from "node:path";

import { readBounded, textOf } from "../commands/ops/files.ts";
import { expandUser } from "../commands/shared/paths.ts";
import { isAbsent } from "../commands/shared/sandbox.ts";
import { splitLines, strip } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { readStdin } from "../stdin-handover.ts";
import { climbs } from "./sandbox.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

/** Python accepts 16 MiB; a longer report is its to read. */
const REPORT_BYTES = 256 * 1024;
const STATUS = pythonRegex(String.raw`^STATUS: (DONE|BLOCKED|INCOMPLETE|ESCALATE)(?:\s+.*)?\Z`);
/** `Path(raw).expanduser()`; `..` and the spellings pathlib would rewrite first stay Python's. */
export function userPath(env: LedgerEnv, raw: string): string {
  // pathlib drops a leading `./` before it looks for `~`.
  const first = raw.split("/").find((part) => part !== "" && part !== ".");
  if (!raw.startsWith("~") && !raw.startsWith("/") && first?.startsWith("~") === true)
    deferNow("home path spelling needs Python");
  const path = expandUser(raw, env.env?.HOME) ?? deferNow("home path needs Python");
  if (climbs(path)) deferNow("a path with .. needs Python");
  return path;
}

export type ReportText = { raw: Buffer; text: string };

export function readReport(env: LedgerEnv, path: string): ReportText {
  let raw: Buffer;
  let text: string;
  if (path === "-") {
    raw = readStdin(16 * 1024 * 1024) ?? deferNow("report from stdin needs Python");
    text = raw.toString("utf8");
  } else {
    const read = readBounded(resolve(env.cwd, userPath(env, path)), REPORT_BYTES);
    const decoded = textOf(read, REPORT_BYTES);
    if (!Buffer.isBuffer(read) || decoded === undefined)
      deferNow("report present but not a small UTF-8 file");
    raw = read;
    text = decoded;
  }
  return { raw, text: text.replaceAll("\r\n", "\n").replaceAll("\r", "\n") };
}

// Prefix object keys to preserve insertion order for integer-like keys. Keep JSON's last value
// for duplicate keys, and accept Python's non-finite constants without turning them into text.
const jsonTokens = pythonRegex(
  String.raw`"(?:[^"\\]|\\(?:.|\n))*"([ \r\n\t]*:)?|-?Infinity|NaN|[-0-9][0-9.eE+-]*`,
  "g",
);
const integer = pythonRegex(String.raw`^-?[0-9]+\Z`);

export function reportTexts(raw: string): string[] {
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
    return [body];
  }
  const texts: string[] = [];
  const pending = [payload];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === "string") texts.push(value);
    if (value !== null && typeof value === "object")
      for (const child of Object.values(value).reverse()) pending.push(child);
  }
  return texts;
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

export function sidecar(env: LedgerEnv, path: string): { sidecar?: string } {
  if (!path) return {};
  const file = resolve(env.cwd, userPath(env, path));
  if (isAbsent(file)) deferNow("sidecar disappeared");
  const bytes = readBounded(file, REPORT_BYTES);
  if (!Buffer.isBuffer(bytes) || bytes.length > REPORT_BYTES) deferNow("sidecar needs Python");
  return { sidecar: bytes.toString("base64") };
}
