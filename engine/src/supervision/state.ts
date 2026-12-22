// Files of the local tick, all in the plans dir:
//   .conversations.snapshot.json  the snapshot it reads unless `--snapshot` names another
//   .conversations.local.json     its claim state, replaced atomically; a quiet tick leaves it alone
//   .conversations.tick.json      Python's claim state: read (the later day per key wins), never written
//   .supervision.envelopes.jsonl  one appended line per envelope, rotated to `.1` once it holds
//                                 `tick.outbox_max_bytes` (default 1 MiB) unless `.1` still holds
//                                 lines: the consumer removes or empties `.1` once it has read it,
//                                 and until then the outbox grows past the limit, losing nothing
//   .supervision.tick.lock        held for the whole tick (session-ctx pid lock, stale ones reclaimed)
// Delivery is effectively once: the claims and the envelope lines still to deliver (`pending`) are
// written atomically first, then appended to the outbox, skipping lines it already holds, and every
// tick first re-delivers the previous `pending`, then clears it. A crash or a failed append never
// loses an envelope, and a retry never appends one twice. A torn last line (a crash mid-append)
// is ended with a newline before the next append, and an append cut short (a file size limit)
// is undone. No read or write follows a symlink or blocks on a FIFO: the snapshot and claim
// states are read as regular files of at most 64 MiB, and the outbox opens
// with O_NOFOLLOW, the state goes through an O_EXCL temp file with a random suffix, and a state
// path that is not a regular file is refused.
import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

import { releaseLock, tryAcquireLock } from "../session-ctx/file-store.ts";
import { readRegular } from "./plans.ts";

export const SNAPSHOT = ".conversations.snapshot.json";
const STATE = ".conversations.local.json";
const PYTHON_STATE = ".conversations.tick.json";
const OUTBOX = ".supervision.envelopes.jsonl";

/** A state path that is a link, FIFO, device or directory; removing it is the repair. */
export class NotRegularFile extends Error {}
const notRegular = (path: string) => new NotRegularFile(`${path} is not a regular file; remove it`);

/**
 * Run `critical` under the tick lock: "missing" without the plans dir, "busy" while it is held,
 * "unwritable" when the lock cannot be created there (not a directory, no write access).
 */
export function underLock<T>(
  plansDir: string,
  critical: () => T,
): T | "missing" | "busy" | "unwritable" {
  if (!existsSync(plansDir)) return "missing";
  let lock: ReturnType<typeof tryAcquireLock>;
  try {
    lock = tryAcquireLock(join(plansDir, ".supervision.tick"));
  } catch (error) {
    if (typeof (error as NodeJS.ErrnoException).code === "string") return "unwritable";
    throw error;
  }
  if (lock === null) return "busy";
  try {
    return critical();
  } finally {
    releaseLock(lock);
  }
}

/** File text, or undefined when it does not exist; other read errors throw. */
export function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** A snapshot or claim state's text, or undefined when it does not exist; a link or FIFO throws. */
export function readPlain(path: string): string | undefined {
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return undefined;
  const read = readRegular(path, 64 * 1024 * 1024);
  if ("skip" in read) throw new Error(`${path} is ${read.skip}`);
  return read.bytes.toString("utf8");
}

type Days = Record<string, string>;

function parsed(text: string | undefined): Record<string, unknown> {
  const value = JSON.parse(text ?? "{}") as unknown;
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function days(state: Record<string, unknown>): Days {
  const found = state.days;
  return typeof found === "object" && found !== null ? (found as Days) : {};
}

export interface Claims {
  days: Days;
  fallback: boolean;
  /** Envelope JSON lines the previous tick recorded for delivery. */
  pending: string[];
  /** The previous tick's `observed_at`, when it recorded one. */
  observed: string | undefined;
}

/** Both runners' claims, the later day per key; Python state that does not parse is none. */
export function readClaims(plansDir: string): Claims {
  const text = readPlain(join(plansDir, PYTHON_STATE));
  let python: Days = {};
  try {
    python = days(parsed(text));
  } catch {
    python = {};
  }
  const local = parsed(readPlain(join(plansDir, STATE)));
  const merged = { ...python };
  for (const [key, day] of Object.entries(days(local))) {
    const seen = Object.hasOwn(merged, key) ? merged[key] : undefined;
    if (seen === undefined || day > seen) merged[key] = day;
  }
  const lines: unknown[] = Array.isArray(local.pending) ? local.pending : [];
  const pending = lines.filter((line): line is string => typeof line === "string");
  const observed = typeof local.observed_at === "string" ? local.observed_at : undefined;
  return { days: merged, fallback: local.fallback === "llm", pending, observed };
}

function openOutbox(path: string): number {
  const flags = constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW;
  const fd = openSync(path, flags, 0o600);
  if (fstatSync(fd).isFile()) return fd;
  closeSync(fd);
  throw notRegular(path);
}

/** Write all of `text`, past short writes; a write that takes no bytes or fails throws. */
function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  for (let at = 0; at < bytes.length;) {
    const wrote = writeSync(fd, bytes, at);
    if (wrote < 1) throw new Error("the write took no bytes");
    at += wrote;
  }
}

/** Append the envelope lines the outbox does not hold yet, rotating it first when it is full. */
export function deliver(plansDir: string, lines: readonly string[], maxBytes: number): void {
  if (lines.length === 0) return;
  const path = join(plansDir, OUTBOX);
  const reader = openOutbox(path);
  let text: string;
  try {
    text = readFileSync(reader, "utf8");
    if (text !== "" && !text.endsWith("\n")) writeSync(reader, "\n");
  } finally {
    closeSync(reader);
  }
  const held = new Set(text.split("\n"));
  const fresh = lines.filter((line) => !held.has(line));
  if (fresh.length === 0) return;
  const rotated = `${path}.1`;
  const unread = lstatSync(rotated, { throwIfNoEntry: false })?.size ?? 0;
  if (Buffer.byteLength(text) >= maxBytes && unread === 0) renameSync(path, rotated);
  const fd = openOutbox(path);
  const size = fstatSync(fd).size;
  try {
    writeAll(fd, fresh.map((line) => line + "\n").join(""));
  } catch (error) {
    ftruncateSync(fd, size);
    throw error;
  } finally {
    closeSync(fd);
  }
}

/** Replace the claim state atomically; the temp file is removed when anything fails. */
export function writeState(plansDir: string, state: Record<string, unknown>): void {
  writeAtomic(join(plansDir, STATE), JSON.stringify(state) + "\n");
}

/** Replace a regular file (mode 0600) through an O_EXCL temp file with a random suffix. */
export function writeAtomic(path: string, text: string): void {
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (current !== undefined && !current.isFile()) throw notRegular(path);
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const fd = openSync(temp, flags, 0o600);
  try {
    try {
      writeAll(fd, text);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}
