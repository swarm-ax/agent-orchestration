import { pythonRegex } from "../parity/regex.ts";
import { UnsupportedBacklog, type Row } from "./identity.ts";

const stringToken = pythonRegex(String.raw`"(?:[^"\\]|\\.)*"`, "g");
const decimalToken = pythonRegex(String.raw`[0-9][.eE]`);

export function filingKey(row: Row): string | undefined {
  if (row.event === "filing" && typeof row.repo === "string" && typeof row.ref === "string")
    return JSON.stringify([row.repo, row.ref]);
  return undefined;
}

export function latestFilings<T>(entries: readonly T[], rowOf: (entry: T) => Row): Map<string, T> {
  const latest = new Map<string, T>();
  for (const entry of entries) {
    const key = filingKey(rowOf(entry));
    if (key !== undefined) latest.set(key, entry);
  }
  return latest;
}

export function requireIntegerSpelling(source: string): void {
  // Python distinguishes integer tokens from decimal and exponent spellings.
  if (decimalToken.test(source.replaceAll(stringToken, "")))
    throw new UnsupportedBacklog("decimal JSON spelling in integer-sensitive evidence row");
}

export function checkIntegerFields(entries: readonly { row: Row; source: string }[]): void {
  for (const { row, source } of entries) {
    const filing = row.event === "filing" && Array.isArray(row.rows);
    const hold = row.event === "dispatch-hold" && typeof row.hold_dedupe_minutes === "number";
    if (filing || hold) requireIntegerSpelling(source);
  }
}
