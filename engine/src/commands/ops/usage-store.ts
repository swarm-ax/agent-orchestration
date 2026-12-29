import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { markWrite } from "../../slice-router/wrote.ts";
import { archivesOf, suffixesOf } from "../ledger/reader.ts";
import {
  hostLine,
  LEDGER_LOCK,
  needsCreateCheck,
  prepareHostId,
  prepareLedgerDir,
  resolveLedgerDir,
  withLedgerLock,
} from "../ledger/store.ts";
import { parseJson } from "../selection/io.ts";
import { deferNow } from "../selection/types.ts";
import { skillFile, textOf } from "./files.ts";

type Env = Readonly<Record<string, string | undefined>>;

const { O_APPEND, O_CREAT, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY } = fs.constants;
const MAX_BYTES = 1 << 20;
const MAX_LINES = 5000;
const PARTIAL = "the ledger ends in a partial row";
const utf8 = new TextDecoder("utf-8", { fatal: true });
const VERSION = pythonRegex(String.raw`^ {2}version: *"([0-9]+\.[0-9]+\.[0-9]+)"\s*\Z`);

/** A failure after the first byte was attempted: the row may exist, so it never becomes a defer. */
export class UsageWriteFailed extends Error {}

const errno = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

function closeQuietly(fd: number): void {
  try {
    fs.closeSync(fd);
  } catch {
    // The descriptor is gone either way; a row that was written is already on disk.
  }
}

/** One open decides everything: a link, FIFO, device or directory defers; only ENOENT is absent. */
function openPlain(path: string, flags: number, mode = 0): number | undefined {
  let fd: number;
  try {
    fd = fs.openSync(path, flags | O_NOFOLLOW | O_NONBLOCK, mode);
  } catch (error) {
    return errno(error) === "ENOENT"
      ? undefined
      : deferNow("a ledger path is a link or unreadable");
  }
  let plain = false;
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile()) return deferNow("a ledger path is not a plain file");
    if (flags === (O_WRONLY | O_APPEND) && needsCreateCheck(path, info.uid))
      deferNow("ledger needs Python create check");
    plain = true;
  } finally {
    if (!plain) closeQuietly(fd);
  }
  return fd;
}

/** The bytes of a plain file, `undefined` when it is absent; anything else defers. */
export function readPlain(path: string, max = MAX_BYTES): Buffer | undefined {
  const fd = openPlain(path, O_RDONLY);
  if (fd === undefined) return undefined;
  try {
    const buffer = Buffer.alloc(max + 1);
    let size = 0;
    for (let count = 1; count > 0 && size <= max; size += count)
      count = fs.readSync(fd, buffer, size, max + 1 - size, null);
    return size > max ? deferNow("a file is too large to read here") : buffer.subarray(0, size);
  } finally {
    closeQuietly(fd);
  }
}

/** `os.getcwd()`: the physical working directory, which `abspath` and `realpath` start from. */
export function physical(path: string): string {
  try {
    return fs.realpathSync(path);
  } catch {
    return deferNow("the working directory is unreadable");
  }
}

/** `installed_skill_version`: the `version` line of the SKILL.md front matter of the installed skill. */
export function skillVersion(env?: Readonly<Record<string, string | undefined>>): string {
  const skillMd = skillFile("SKILL.md", env);
  let text = "";
  try {
    text = fs.readFileSync(skillMd, "utf8");
  } catch {
    return deferNow("skill version needs Python");
  }
  const [first, ...lines] = text.split("\n");
  for (const line of first?.trim() === "---" ? lines : []) {
    if (line.trim() === "---") break;
    const found = VERSION.exec(line)?.[1];
    if (found !== undefined) return found;
  }
  return deferNow("skill version needs Python");
}

/** `os.listdir(plans)`: absent is quiet; a plan or snapshot file would attribute threads. */
export function requireQuietPlans(dir: string, attributes = true): void {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    if (errno(error) !== "ENOENT") deferNow("the plans directory is unreadable");
  }
  const plan = (name: string): boolean =>
    (name.endsWith(".md") && !name.endsWith(".log.md")) || name.endsWith(".threads.json");
  if (attributes && names.some(plan)) deferNow("plan files attribute threads");
}

function isRecorded(line: string, key: string): boolean {
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    if (line.includes(key) || line.includes("\\")) deferNow("a ledger row needs Python");
    return false;
  }
  if (typeof row !== "object" || row === null || Array.isArray(row)) return false;
  const { event, run_key: runKey } = row as Record<string, unknown>;
  return event === "usage" && runKey === key;
}

/**
 * What Python's `append_usage` looks at before it decides: is this `run_key` already a usage row?
 * Only a plain, small, newline-terminated UTF-8 ledger is read the way Python reads it; `undefined`
 * is a ledger that ends in a partial row.
 */
function scan(path: string, key: string): { found: boolean; fresh: boolean } | undefined {
  const bytes = readPlain(path);
  if (bytes === undefined || bytes.length === 0) return { found: false, fresh: true };
  if (bytes[bytes.length - 1] !== 0x0a) return undefined;
  let text = "";
  try {
    text = utf8.decode(bytes);
  } catch {
    return deferNow("the ledger is not UTF-8");
  }
  const lines = text.split("\n");
  if (text.includes("\r") || lines.length > MAX_LINES) return deferNow("the ledger needs Python");
  return { found: lines.some((line) => isRecorded(line, key)), fresh: false };
}

/** The ledger path Python's store uses (`realpath`), when the directory holds no other layout. */
type Target = { real: string; locked: boolean; missing: boolean; archives: string[] };

function resolveLedger(ledger: string): Target {
  const name = basename(ledger);
  if (name === "" || name === "." || name === "..") return deferNow("ledger name needs Python");
  let folder = "";
  let missing = false;
  try {
    const found = resolveLedgerDir(dirname(ledger));
    folder = found.realDir;
    missing = found.missing;
  } catch {
    return deferNow("the ledger directory is missing or unreadable");
  }
  const real = join(folder, name);
  if (missing) return { real, locked: false, missing: true, archives: [] };
  const suffixes = suffixesOf(real);
  const archives = archivesOf(real);
  const allowed = [
    ".lock",
    LEDGER_LOCK,
    LEDGER_LOCK + "-journal",
    ".usage.jsonl.lock",
    ".usage.jsonl" + LEDGER_LOCK,
    ".usage.jsonl" + LEDGER_LOCK + "-journal",
    ".gates.json",
    ".receipts",
    ...archives.map((path) => path.slice(real.length)),
  ];
  if (suffixes.some((entry) => !allowed.includes(entry)))
    deferNow("split, ordered or rotated ledger");
  return { real, locked: suffixes.includes(LEDGER_LOCK), missing: false, archives };
}

/** Bound archive evidence before the lock, then check it again under the writer's lock. */
function archiveLines(archives: readonly string[]): string[] {
  let remaining = MAX_BYTES;
  const lines: string[][] = [];
  for (const archive of archives) {
    const bytes = readPlain(archive, remaining) ?? deferNow("archive disappeared");
    remaining -= bytes.length;
    const text = textOf(bytes, bytes.length) ?? deferNow("archive is not UTF-8");
    if (text.includes("\r") || !text.endsWith("\n")) deferNow("archive lines need Python");
    lines.push(text.slice(0, -1).split("\n"));
  }
  return lines.flat();
}

function checkManualArchives(archives: readonly string[], key: string): void {
  const lines = archiveLines(archives);
  // A single run uses the fast key scan in Python while the active line count is below the cap.
  if (lines.length > MAX_LINES || lines.some((line) => isRecorded(line, key)))
    deferNow("a manual run needs Python to check archived usage");
}

function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  for (let done = 0; done < bytes.length;) {
    const count = fs.writeSync(fd, bytes, done, bytes.length - done);
    if (count <= 0) throw Object.assign(new Error("short write"), { code: "short write" });
    done += count;
  }
}

/** The row goes in with one append; from the first write on every failure is final and loud. */
function appendRow(path: string, makeLine: () => string, fresh: boolean): void {
  const flags = O_WRONLY | O_APPEND;
  let fd = openPlain(path, flags);
  if (fd === undefined) {
    markWrite(path);
    fd = openPlain(path, flags | O_CREAT, 0o666) ?? deferNow("directory vanished");
  }
  try {
    markWrite(path);
    writeAll(fd, makeLine());
    fs.fsyncSync(fd);
    if (fresh) {
      const folder = fs.openSync(dirname(path), O_RDONLY | O_DIRECTORY);
      try {
        fs.fsyncSync(folder);
      } finally {
        closeQuietly(folder);
      }
    }
  } catch (error) {
    throw new UsageWriteFailed(errno(error) ?? "unknown");
  } finally {
    closeQuietly(fd);
  }
}

/**
 * Appends one usage row unless its `run_key` is already recorded; `true` when it was written.
 * The layout, the host identity and the ledger are checked before the lock file exists. The ledger
 * is then read again under the lock.
 */
export function appendUsage(
  ledger: string,
  env: Env,
  key: string,
  makeLine: (host: string) => string,
): boolean {
  const { real, missing, archives } = resolveLedger(ledger);
  checkManualArchives(archives, key);
  const prepared = hostLine(env, makeLine);
  // A writer makes the lock before it appends, so a partial row beside a lock may be one in progress.
  if (!missing && scan(real, key) === undefined && !resolveLedger(ledger).locked) deferNow(PARTIAL);
  if (!missing) {
    const writable = openPlain(real, O_WRONLY | O_APPEND);
    if (writable !== undefined) closeQuietly(writable);
  }
  if (missing) prepareLedgerDir(real);
  return withLedgerLock(real, () => {
    checkManualArchives(resolveLedger(real).archives, key);
    const seen = scan(real, key) ?? deferNow(PARTIAL);
    if (seen.found) {
      prepareHostId(env).ensure();
      return false;
    }
    appendRow(real, typeof prepared === "string" ? () => prepared : prepared, seen.fresh);
    return true;
  });
}

/** Python rotates a single ledger past this size; a capture that would reach it stays in Python. */
const ROTATE_BYTES = 2 * 1024 * 1024;
export type BulkRow = { key: string; line: (host: string) => string };
type Batch = { added: string[]; fresh: boolean };

/** `_usage_batch` over a strict read of the whole ledger: which rows are new, and do they fit. */
function batch(
  { real: path, archives }: Target,
  rows: readonly BulkRow[],
  host: string,
  limit: number,
): Batch {
  const bytes = readPlain(path, ROTATE_BYTES) ?? Buffer.alloc(0);
  if (bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a) deferNow(PARTIAL);
  // `textOf` keeps a leading BOM: Python skips such a row as invalid JSON.
  const text = textOf(bytes, bytes.length) ?? deferNow("the ledger is not UTF-8");
  if (text.includes("\r")) return deferNow("the ledger needs Python");
  const recorded = new Set<unknown>();
  let count = 0;
  for (const line of [...archiveLines(archives), ...text.split("\n")].filter(
    (each) => each !== "",
  )) {
    const row = parseJson(line);
    if (typeof row !== "object" || row === null || Array.isArray(row))
      return deferNow("a ledger row needs Python");
    const { event, run_key: runKey } = row as Record<string, unknown>;
    if (event !== "usage") continue;
    count++;
    recorded.add(runKey);
  }
  const added: string[] = [];
  for (const row of rows) {
    if (recorded.has(row.key)) continue;
    recorded.add(row.key);
    added.push(row.line(host));
  }
  if (added.length > 0 && added.length > limit - count) return deferNow("the usage row limit");
  const size = added.reduce((sum, line) => sum + Buffer.byteLength(line), bytes.length);
  if (size >= ROTATE_BYTES) return deferNow("the capture would rotate the ledger");
  return { added, fresh: bytes.length === 0 };
}

/** Confirms a plain, readable single-layout ledger and host identity already exist on disk. */
export function requireExistingSingleLedger(ledger: string, env: Env): void {
  const target = resolveLedger(ledger);
  if (target.missing || readPlain(target.real, ROTATE_BYTES) === undefined)
    deferNow("ledger needs Python");
  const host = prepareHostId(env);
  if (host.value === undefined) deferNow("host identity needs Python");
  batch(target, [], host.value, MAX_LINES);
}

/** Appends every row whose `run_key` is new, all or none; returns how many were written. */
export function appendBulk(
  ledger: string,
  env: Env,
  rows: readonly BulkRow[],
  limit: number,
): number {
  const target = resolveLedger(ledger);
  const { real, missing } = target;
  const host = prepareHostId(env);
  const marker = host.value ?? crypto.randomUUID().replaceAll("-", "");
  batch(target, rows, marker, limit); // everything that defers does so before the lock exists
  if (!missing) {
    const writable = openPlain(real, O_WRONLY | O_APPEND);
    if (writable !== undefined) closeQuietly(writable);
  }
  if (missing) prepareLedgerDir(real);
  return withLedgerLock(real, () => {
    const { added, fresh } = batch(resolveLedger(real), rows, marker, limit);
    if (added.length > 0)
      appendRow(
        real,
        () =>
          host.value !== undefined
            ? added.join("")
            : added.join("").replaceAll(`"host_id":"${marker}"`, `"host_id":"${host.ensure()}"`),
        fresh,
      );
    else if (host.value === undefined) host.ensure();
    return added.length;
  });
}
