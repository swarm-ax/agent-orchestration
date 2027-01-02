// JsonlStore.commit for prepared batches without a scan or an explicit deduplication key.
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
} from "node:fs";
import { dirname } from "node:path";

import { markWrite, syncMode } from "../../slice-router/wrote.ts";
import { deferNow } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import {
  AppendFailed,
  archiveLedger,
  openStream,
  validateStream,
  prepareLedgerDir,
  resolveLine,
  syncAndRelease,
  withLedgerLock,
  writeRow,
  writeAllBytes,
  type LedgerLock,
} from "./store.ts";

type Mode = "S" | "M";
interface Batch {
  readonly split: boolean;
  readonly telemetry: boolean;
  readonly rotateAt: number;
  readonly usageRotateAt: number;
  readonly durable: boolean;
  readonly locks?: LedgerLock | undefined;
  /** Runs only under the writers' lock (never before dir create or layout switch); true skips with 0 writes. */
  readonly skip?: () => boolean;
  /** Hold both `real` and `.usage.jsonl` locks across `skip`, any layout switch, and `write`. */
  readonly skipBothLocks?: boolean;
  readonly guard?: () => boolean;
  readonly ready?: () => void;
}
interface State {
  real: string;
  usage: string;
  order: string;
  desired: Mode;
  changed: boolean;
  options: Batch;
}
function mark(state: State, path: string): void {
  markWrite(path);
  state.changed = true;
}
function orderFile(path: string, flags: number): number {
  const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o666);
  try {
    if (fstatSync(fd).isFile()) return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  closeSync(fd);
  return deferNow("ledger order is not a regular file");
}
function syncOrder(state: State, fd: number): void {
  if (state.options.durable && syncMode() === "none") fsyncSync(fd);
}
// Only the exclusive pair of locks permits a backwards scan and truncation.
function mode(state: State, repair = false): string | undefined {
  if (isAbsent(state.order)) return undefined;
  const fd = orderFile(state.order, repair ? constants.O_RDWR : constants.O_RDONLY);
  try {
    const size = fstatSync(fd).size;
    const bytes = Buffer.alloc(repair ? 4096 : 1);
    let end = size;
    let found: string | undefined;
    while (end) {
      const length = Math.min(bytes.length, end);
      if (readSync(fd, bytes, 0, length, end - length) !== length)
        throw new Error("short order read");
      for (let i = length - 1; i >= 0; i--) {
        const byte = bytes[i] ?? 0;
        if (!repair || byte === 83 || byte === 77) {
          found = String.fromCharCode(byte);
          break;
        }
        end--;
      }
      if (found !== undefined) break;
    }
    if (repair && end < size && (end > 0 || isAbsent(state.usage))) {
      mark(state, state.order);
      ftruncateSync(fd, end);
      syncOrder(state, fd);
    }
    return found;
  } finally {
    closeSync(fd);
  }
}
// Another stream can append before fstat. Only our own O_APPEND descriptor's position
// identifies the reservation. Single mode has one target. Without fdinfo split batches take both locks.
function reserve(state: State, both: boolean): number {
  mark(state, state.order);
  const fd = orderFile(state.order, constants.O_CREAT | constants.O_WRONLY | constants.O_APPEND);
  try {
    writeAllBytes(fd, Buffer.from(state.desired));
    syncOrder(state, fd);
    if (both || state.desired === "M") return fstatSync(fd).size;
    const info = readFileSync(`/proc/self/fdinfo/${fd}`, "utf8");
    const pos = Number(info.split("\n")[0]?.split(":")[1]);
    if (!Number.isSafeInteger(pos) || pos < 1) throw new Error("missing ledger reservation offset");
    return pos;
  } finally {
    closeSync(fd);
  }
}
function bothLocks<T>(state: State, work: () => T): T {
  const locks = state.options.locks;
  return withLedgerLock(state.real, () => withLedgerLock(state.usage, work, locks), locks);
}
function switchLocked(state: State): boolean {
  const current = mode(state, true);
  if (current === undefined && !isAbsent(state.usage))
    throw new AppendFailed(`restore ${state.order} from the same backup as ${state.usage}`);
  if ((current ?? "M") === state.desired) return current !== undefined;
  if ((lstatSync(state.real, { throwIfNoEntry: false })?.size ?? 0) > 0) {
    const fd = openSync(
      state.real,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    try {
      if (!fstatSync(fd).isFile()) return deferNow("ledger is not a regular file");
      archiveLedger(state.real, fd, state.options.durable, () => {
        state.changed = true;
      });
    } finally {
      closeSync(fd);
    }
  }
  reserve(state, true);
  return true;
}
type PreparedRow = string | (() => string);
type Lines = (ordered: boolean) => readonly PreparedRow[];

// Insert the field without parsing JSON again (Python floats and large integers must survive).
function numbered(unit: string, order: number): string {
  const prefix = '{"_ledger_order":' + String(order) + ",";
  return prefix + unit.slice(1).replaceAll("\n{", "\n" + prefix);
}

function commit(
  state: State,
  plain: readonly PreparedRow[],
  numberedRows: readonly PreparedRow[],
): void {
  const { options, real, usage, desired } = state;
  const splitUsage = options.split && options.telemetry;
  const target = splitUsage ? usage : real;
  const limit = splitUsage ? options.usageRotateAt : options.rotateAt;
  const prepare = () => {
    validateStream(target, limit);
    return switchLocked(state);
  };
  const changed = () => {
    state.changed = true;
  };
  const write = (ordered: boolean, both: boolean, skipChecked = false) => {
    if (!skipChecked && options.skip?.() === true) return;
    if (options.guard?.() === false) return;
    validateStream(target, limit);
    const rows = (ordered ? numberedRows : plain).map((row) => {
      // Creating the host id is a write: from here a failure is loud.
      if (typeof row !== "string") state.changed = true;
      return resolveLine(row);
    });
    const order = ordered ? reserve(state, both) : undefined;
    let first = true;
    for (const row of rows) {
      const fd = openStream(target, options.durable, limit, changed);
      try {
        changed();
        if (first) options.ready?.();
        first = false;
        writeRow(fd, order === undefined ? row : numbered(row, order), target);
      } finally {
        syncAndRelease(fd, options.durable);
      }
    }
  };
  if (options.skipBothLocks === true) {
    bothLocks(state, () => {
      if (options.skip?.() === true) return true;
      const current = mode(state);
      if ((current ?? "M") !== desired || (current === undefined && !isAbsent(usage)))
        write(prepare(), true, true);
      else write(current !== undefined, true, true);
      return true;
    });
    return;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const before = mode(state);
    if ((before ?? "M") !== desired || (before === undefined && !isAbsent(usage))) {
      if (options.skip === undefined) bothLocks(state, prepare);
      else {
        bothLocks(state, () => {
          if (options.skip?.() === true) return true;
          write(prepare(), true, true);
          return true;
        });
        return;
      }
    }
    if (desired === "S" && isAbsent("/proc/self/fdinfo")) break;
    if (
      withLedgerLock(
        target,
        () => {
          const current = mode(state);
          if ((current ?? "M") !== desired) return false;
          write(current !== undefined, false);
          return true;
        },
        options.locks,
      )
    )
      return;
  }
  bothLocks(state, () => {
    if (options.skip?.() === true) return true;
    write(prepare(), true, true);
    return true;
  });
}

/** Each unit contains complete nonempty compact JSON object lines (a review pair is one unit).
 * The encoder omits any stale order when ordered. The store stamps every row in the batch. */
export function appendStream(real: string, options: Batch, lines: Lines): void {
  const state: State = {
    real,
    usage: real + ".usage.jsonl",
    order: real + ".order",
    desired: options.split ? "S" : "M",
    changed: false,
    options,
  };
  const numberedRows = lines(true);
  const plain = options.split ? numberedRows : lines(false);
  if (isAbsent(dirname(real))) {
    if (options.guard?.() === false) return;
    prepareLedgerDir(real);
  }
  try {
    commit(state, plain, numberedRows);
  } catch (error) {
    if (!state.changed || error instanceof AppendFailed) throw error;
    throw new AppendFailed(`ledger append failed: ${(error as Error).message}`);
  }
}
