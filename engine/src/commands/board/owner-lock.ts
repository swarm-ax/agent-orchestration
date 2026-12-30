// SQLite compare-and-swap writer and Python-compatible JSON/repr helpers for board owner state
// (`.skill-versions.json`, `.board-nudges.json`), using the repo's permanent `.lock.sqlite` lock
// primitive so the native binary compiles it cleanly without spawning `flock`.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { markWrite } from "../../slice-router/wrote.ts";
import { pyDumps } from "../../supervision/text.ts";
import { action, deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { holdLockDb, tryLockDb } from "../shared/lock-db.ts";
import { isMap, type Json } from "./listing.ts";
import { parseJson, readState, type RawState } from "./read.ts";

export const LOCK_SUFFIX = ".lock.sqlite";
const CAS_RETRIES = 16;
const UNPRINTABLE = pythonRegex(String.raw`[^\x20-\x7e]`);
const INDEX_KEY = pythonRegex(String.raw`^(?:0|[1-9][0-9]*)\Z`);

export const failResult = (msg: string): { kind: "exit"; result: SelectionResult } => ({
  kind: "exit",
  result: handled(1, [action(msg)]),
});

const LOCK_SIDECARS = ["", "-journal", "-wal", "-shm"] as const;

export function checkLockFile(lock: string): void {
  for (const suffix of LOCK_SIDECARS) {
    const info = lstatSync(lock + suffix, { throwIfNoEntry: false });
    if (info === undefined) continue;
    if (!info.isFile()) deferNow("owner lock is not a regular file");
    const badLink = suffix === "" ? info.nlink !== 1 : info.nlink > 1;
    if (
      badLink ||
      (info.mode & 0o077) !== 0 ||
      (info.mode & 0o600) !== 0o600 ||
      info.uid !== process.getuid?.()
    )
      deferNow("owner lock is unsafe");
  }
}

export function touchLock(lock: string): void {
  try {
    tryLockDb(lock)?.release();
  } catch {
    // Best-effort creation on exit paths, matching the previous non-blocking flock touch.
  }
}

function unlinkQuiet(file: string | undefined): void {
  if (file === undefined) return;
  try {
    unlinkSync(file);
  } catch {
    // Already moved or never created.
  }
}

function writeTemp(dir: string, bytes: Buffer): string {
  const temp = join(dir, ".orch-" + randomBytes(6).toString("hex"));
  let fd: number | undefined;
  try {
    fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    for (let done = 0; done < bytes.length;) done += writeSync(fd, bytes, done);
    closeSync(fd);
    return temp;
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    unlinkQuiet(temp);
    throw error;
  }
}

export function writeAtomicText(path: string, text: string): void {
  const temp = writeTemp(dirname(path), Buffer.from(text, "utf8"));
  markWrite(path);
  try {
    renameSync(temp, path);
  } catch (error) {
    unlinkQuiet(temp);
    throw error;
  }
}

function stateMatches(path: string, raw: RawState): boolean {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!raw.exists) return info === undefined;
  if (info === undefined || !info.isFile()) return false;
  return readFileSync(path).equals(raw.bytes);
}

export function casWrite(
  path: string,
  raw: RawState,
  text?: string,
  rename: (from: string, to: string) => void = renameSync,
): "ok" | "retry" | "err" | "defer" {
  let temp: string | undefined;
  try {
    if (text !== undefined) temp = writeTemp(dirname(path), Buffer.from(text, "utf8"));
  } catch {
    return "defer";
  }
  let held: ReturnType<typeof holdLockDb>;
  try {
    held = holdLockDb(path + LOCK_SUFFIX);
  } catch {
    unlinkQuiet(temp);
    return "defer";
  }
  try {
    let matched: boolean;
    try {
      matched = stateMatches(path, raw);
    } catch {
      return "defer";
    }
    if (!matched) return "retry";
    if (temp === undefined) return "ok";
    markWrite(path);
    try {
      rename(temp, path);
      temp = undefined;
      return "ok";
    } catch {
      return "err";
    }
  } finally {
    try {
      held.release();
    } catch {
      // Closing the connection releases the lock.
    }
    unlinkQuiet(temp);
  }
}

export function casCommit(
  path: string,
  missing: string,
  raw: RawState,
  loaded: unknown,
  build: (cur: Json) => string | undefined,
  errMsg: string,
): string | undefined {
  for (let i = 0; i < CAS_RETRIES; i++) {
    const curRaw = i === 0 ? raw : readState(path, missing);
    const cur = i === 0 ? loaded : parseJson(curRaw.text);
    if (!isMap(cur)) return errMsg;
    const body = build(cur);
    const out = casWrite(path, curRaw, body);
    if (out === "ok") return undefined;
    if (out === "defer") return deferNow("owner lock or write failed before replace");
    if (out === "err") return errMsg;
  }
  return deferNow("owner state changed concurrently");
}

function cmpCodePoints(a: string, b: string): number {
  let i = 0;
  for (let j = 0; i < a.length && j < b.length;) {
    const [ca, cb] = [a.codePointAt(i) ?? 0, b.codePointAt(j) ?? 0];
    if (ca !== cb) return ca - cb;
    i += ca > 0xffff ? 2 : 1;
    j += cb > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

/** Python `json.dumps` with default separators (`", "`, `": "`) and `ensure_ascii=True`. */
export function pyJson(value: unknown, sortKeys = false): string {
  if (typeof value === "string") return pyDumps(value);
  if (value === null || typeof value === "boolean" || typeof value === "number")
    return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => pyJson(entry, sortKeys)).join(", ")}]`;
  if (isMap(value)) {
    const entries = Object.entries(value);
    if (sortKeys) entries.sort(([a], [b]) => cmpCodePoints(a, b));
    else if (entries.some(([k]) => INDEX_KEY.test(k)))
      deferNow("integer-like key order needs Python");
    return `{${entries.map(([k, v]) => `${pyDumps(k)}: ${pyJson(v, sortKeys)}`).join(", ")}}`;
  }
  return deferNow("JSON value needs Python");
}

/** Python `repr()` for simple ASCII JSON values used in board error messages. */
export function pyRepr(value: unknown): string {
  if (value === null) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") {
    if (UNPRINTABLE.test(value)) deferNow("error text needs Python");
    if (!value.includes("'")) return `'${value.replaceAll("\\", "\\\\")}'`;
    if (!value.includes('"')) return `"${value.replaceAll("\\", "\\\\")}"`;
    return deferNow("error text needs Python");
  }
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(", ")}]`;
  if (isMap(value))
    return `{${Object.entries(value)
      .map(([k, v]) => `${pyRepr(k)}: ${pyRepr(v)}`)
      .join(", ")}}`;
  return deferNow("error text needs Python");
}
