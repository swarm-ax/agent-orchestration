// The reader of the envelope outbox (#1580), `.1` then the current file, under the tick lock, so
// one reader runs per plans dir and nothing rotates under it. Delivery is at least once: the cursor
// (`offset`, `lastId`, and the inode, which a rotation keeps) advances only after a success and
// applies to a file only when all three match; the envelope `id` is the receiver's duplicate key.
import { Buffer } from "node:buffer";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import {
  runAdapter,
  type AdapterFailure,
  type CommandSettings,
  type Env,
} from "./adapter-command.ts";
import { readRegular } from "./plans.ts";
import { NotRegularFile, writeAtomic } from "./state.ts";

const OUTBOX = ".supervision.envelopes.jsonl";
const CURSOR = ".supervision.delivery-cursor.json";
const REJECTED = ".supervision.rejected.jsonl";
const MAX_OUTBOX_BYTES = 64 * 1024 * 1024;
const BUDGET_MS = 60_000;
const DELIVERY_SECONDS = 30;

export interface DrainOptions {
  delivery: CommandSettings;
  env: Env;
  /** Deadline per envelope; 30 s unless a test shortens it. */
  timeoutSeconds?: number;
  clock?: () => number;
}

export interface Drain {
  delivered: number;
  /** Complete lines still undelivered. */
  pending: number;
  notes: string[];
  failure?: AdapterFailure;
}

interface Cursor {
  offset: number;
  lastId: string | null;
  ino: string;
}

interface Line {
  text: string;
  id: string | null;
  cursor: Cursor;
}

function idOf(text: string): string | null {
  try {
    const value = JSON.parse(text) as unknown;
    if (typeof value !== "object" || value === null || !("id" in value)) return null;
    return typeof value.id === "string" && value.id !== "" ? value.id : null;
  } catch {
    return null;
  }
}

function readCursor(dir: string, notes: string[]): Cursor | undefined {
  const path = join(dir, CURSOR);
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return undefined;
  const read = readRegular(path, 4096);
  if ("skip" in read) throw new Error(`${path} is ${read.skip}`);
  try {
    const value = JSON.parse(read.bytes.toString("utf8")) as Partial<Cursor> | null;
    const { offset, lastId, ino } = value ?? {};
    if (
      typeof offset === "number" &&
      Number.isSafeInteger(offset) &&
      offset > 0 &&
      (typeof lastId === "string" || lastId === null) &&
      typeof ino === "string"
    )
      return { offset, lastId, ino };
  } catch {
    // Reported below: an unreadable cursor re-delivers, it never drops.
  }
  notes.push(`outbox-cursor-invalid: delivering again from the start; receivers dedupe by id`);
  return undefined;
}

/** The byte offset to resume `bytes` at. */
function resume(bytes: Buffer, ino: string, cursor: Cursor | undefined): number {
  if (cursor === undefined || cursor.ino !== ino) return 0;
  const { offset, lastId } = cursor;
  if (offset < 1 || offset > bytes.length || bytes[offset - 1] !== 10) return 0;
  const start = offset < 2 ? 0 : bytes.lastIndexOf(10, offset - 2) + 1;
  return idOf(bytes.toString("utf8", start, offset - 1)) === lastId ? offset : 0;
}

/**
 * The complete lines of `path` not delivered yet, or undefined without the file. A `seal`ed file
 * (`.1`, never appended to again) is removed once read, so its unterminated tail is a line too.
 */
function undelivered(path: string, cursor: Cursor | undefined, seal: boolean): Line[] | undefined {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (info === undefined) return undefined;
  const read = readRegular(path, MAX_OUTBOX_BYTES);
  if ("skip" in read) throw new Error(`${path} is ${read.skip}`);
  const ino = info.ino.toString();
  const lines: Line[] = [];
  // The extra newline ends a torn tail; after a whole line it adds only a blank one.
  const bytes = seal ? Buffer.concat([read.bytes, Buffer.from("\n")]) : read.bytes;
  let at = resume(bytes, ino, cursor);
  for (let end = bytes.indexOf(10, at); end !== -1; end = bytes.indexOf(10, at)) {
    const text = bytes.toString("utf8", at, end);
    at = end + 1;
    const id = idOf(text);
    if (text !== "") lines.push({ text, id, cursor: { offset: at, lastId: id, ino } });
  }
  return lines;
}

/** Keep a bad line aside; a link, FIFO or device in its place throws without blocking. */
function keepRejected(path: string, text: string): void {
  const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = constants;
  const fd = openSync(path, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) throw new NotRegularFile(`${path} is not private`);
    writeFileSync(fd, text + "\n");
  } finally {
    closeSync(fd);
  }
}

/** False when the line could not be kept: the rest of the outbox is still delivered. */
function setAside(dir: string, line: Line, result: Drain): boolean {
  try {
    keepRejected(join(dir, REJECTED), line.text);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const reason = `a line without an envelope id was not kept in ${REJECTED} (${(error as NodeJS.ErrnoException).code ?? error.message}); remove it`;
    result.failure = { code: "outbox-unreadable", reason };
    result.notes.push(`outbox-bad-line: ${reason}`); // survives a later delivery failure
    return false;
  }
  result.notes.push(`outbox-bad-line: a line without an envelope id is kept in ${REJECTED}`);
  return true;
}

function drain(dir: string, options: DrainOptions, result: Drain): void {
  const cursor = readCursor(dir, result.notes);
  const paths = [`${join(dir, OUTBOX)}.1`, join(dir, OUTBOX)];
  const files = paths.map((path, index) => undelivered(path, cursor, index === 0));
  result.pending = files.reduce((sum, lines) => sum + (lines?.length ?? 0), 0);
  const { command } = options.delivery;
  if (command === undefined) {
    if (options.delivery.invalid !== undefined) {
      result.failure = options.delivery.invalid;
      return;
    }
    const reason = `${result.pending} envelope(s) wait in ${OUTBOX}; set preferences.supervision.delivery_command`;
    if (result.pending > 0) result.failure = { code: "delivery-command-missing", reason };
    return;
  }
  const clock = options.clock ?? Date.now;
  const started = clock();
  // The cursor never passes a bad line that was not kept: what follows is sent again each run.
  let unkept = false;
  for (const [index, lines] of files.entries()) {
    for (const line of lines ?? []) {
      if (line.id === null) {
        if (!setAside(dir, line, result)) {
          unkept = true;
          continue;
        }
      } else {
        if (clock() - started >= BUDGET_MS) {
          result.notes.push(`${result.pending} envelope(s) left for the next run`);
          return;
        }
        const run = runAdapter("delivery", command, {
          env: options.env,
          input: line.text + "\n",
          timeoutSeconds: options.timeoutSeconds ?? DELIVERY_SECONDS,
          maxBytes: 1024 * 1024,
        });
        if (!run.ok) {
          result.failure = run.failure;
          return;
        }
        result.delivered += 1;
      }
      if (!unkept) writeAtomic(join(dir, CURSOR), JSON.stringify(line.cursor) + "\n");
      result.pending -= 1;
    }
    // `.1` is delivered in full.
    if (index === 0 && !unkept && lines !== undefined) rmSync(paths[0] ?? "", { force: true });
  }
}

/** Deliver what the outbox holds past the cursor. Call it under the dir's tick lock. */
export function drainOutbox(dir: string, options: DrainOptions): Drain {
  const result: Drain = { delivered: 0, pending: 0, notes: [] };
  try {
    drain(dir, options, result);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const reason = (error as NodeJS.ErrnoException).code ?? error.message;
    result.failure = { code: "outbox-unreadable", reason };
  }
  return result;
}

/**
 * Drain a dir into a run's notes and errors. An unconfigured command is a note only on a run that
 * added envelopes (`fresh`), so quiet hours stay quiet; every other failure is an error.
 */
export function drainInto(
  dir: string,
  options: DrainOptions,
  fresh: boolean,
  run: { notes: string[]; errors: string[] },
): void {
  const { notes, failure } = drainOutbox(dir, options);
  run.notes.push(...notes.map((note) => `${dir}: ${note}`));
  if (failure === undefined) return;
  const line = `${dir}: ${failure.code}: ${failure.reason}`;
  if (failure.code !== "delivery-command-missing") run.errors.push(line);
  else if (fresh) run.notes.push(line);
}
