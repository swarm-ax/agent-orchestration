import { resolve } from "node:path";

import { JsonDecodeError } from "../commands/landing/forge/errors.ts";
import { isDict, isList, pyJsonLoads, type PyJson } from "../commands/landing/forge/py-json.ts";
import { readBounded, textOf } from "../commands/ops/files.ts";
import { expandUser } from "../commands/shared/paths.ts";
import { defer as deferFeature, rejectInput, type LedgerEnv } from "./report-refusal.ts";

const REPORT_BYTES = 16 * 1024 * 1024;

export function readReportTexts(env: LedgerEnv, path: string): string[] {
  const expanded = expandUser(path, env.env?.HOME);
  if (expanded === undefined) deferFeature("report from a named or unknown home");
  const text = textOf(readBounded(resolve(env.cwd, expanded), REPORT_BYTES), REPORT_BYTES);
  if (text === undefined)
    rejectInput(
      "report is unreadable, too large, or not valid UTF-8",
      "pass a readable UTF-8 report of at most 16 MiB with --report",
    );
  return reportTexts(text.replaceAll("\r\n", "\n").replaceAll("\r", "\n"));
}

export const stripBom = (text: string): string =>
  text.startsWith("\uFEFF") ? text.slice(1) : text;

/** Walk adapter values in Python dict order, ignoring metadata keys and number values. */
function reportTexts(raw: string): string[] {
  const text = stripBom(raw);
  let value: PyJson;
  try {
    value = pyJsonLoads(text, false, true);
  } catch (error) {
    if (error instanceof JsonDecodeError) return [text];
    throw error;
  }
  const texts: string[] = [];
  const pending = [value];
  while (pending.length > 0) {
    const item = pending.pop();
    if (typeof item === "string") texts.push(item);
    const nested = isDict(item) ? Array.from(item.values()) : isList(item) ? item : [];
    for (let i = nested.length - 1; i >= 0; i--) {
      const child = nested[i];
      if (child !== undefined) pending.push(child);
    }
  }
  return texts;
}
