import { Buffer } from "node:buffer";
import type { ChildProcess } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import process from "node:process";

// Standard input that a command read before it left the call to Python. The bytes stay here, so that
// the dispatcher (`dispatcher.ts`) can give Python all of them, then what is still to come.
//
// The engine never waits longer than this for the end of the input: Python may refuse the call
// without reading it, while its writer stays open.
const DEFAULT_WAIT_MS = 1_000;
const MAX_WAIT_MS = 60_000;
/** How often the rest is looked for once Python has the call. */
const POLL_MS = 10;

function isPositiveDigits(raw: string): boolean {
  if (raw.length === 0 || raw.charCodeAt(0) < 49 || raw.charCodeAt(0) > 57) return false;
  for (let i = 1; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function waitMs(): number {
  const raw = process.env.AO_STDIN_WAIT_MS ?? "";
  if (!isPositiveDigits(raw)) return DEFAULT_WAIT_MS;
  const parsed = Number(raw);
  return parsed <= MAX_WAIT_MS ? parsed : DEFAULT_WAIT_MS;
}

let rpcNoStdin = false;
export function setRpcNoStdin(value: boolean): boolean {
  const prior = rpcNoStdin;
  rpcNoStdin = value;
  return prior;
}

let taken: Buffer[] | undefined;
let input = 0;
let size = 0;
let ended = false;

export function resetStdinHandover(): void {
  const fd = input;
  taken = undefined;
  input = 0;
  size = 0;
  ended = false;
  if (fd === 0) return;
  try {
    closeSync(fd);
  } catch {
    return;
  }
}

/**
 * A descriptor of standard input whose reads never block, or `undefined` for one that has none: a
 * terminal, a device, a socket, or a pipe outside Linux. Opening the pipe again gives it a
 * non-blocking mode of its own; the mode of fd 0 is shared with other processes.
 */
function openInput(): number | undefined {
  try {
    const info = fstatSync(0);
    if (info.isFile()) return 0;
    if (!info.isFIFO() || process.platform !== "linux") return undefined;
    return openSync("/proc/self/fd/0", constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
}

/** Takes the bytes that are there; `undefined` when none are there yet. An error ends the input. */
function next(fd: number): Buffer | undefined {
  const block = Buffer.alloc(65_536);
  let count = 0;
  try {
    count = readSync(fd, block, 0, block.length, null);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EAGAIN") return undefined;
  }
  ended = count === 0;
  return Buffer.from(block.subarray(0, count));
}

/** Reads until more than `limit` bytes are held, the input ends or `deadline` passes. */
function pull(fd: number, chunks: Buffer[], limit: number, deadline: number): void {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (!ended && size <= limit && performance.now() < deadline) {
    const chunk = next(fd);
    if (chunk === undefined) {
      Atomics.wait(pause, 0, 0, 2);
      continue;
    }
    size += chunk.length;
    chunks.push(chunk);
  }
}

/**
 * All of standard input, or `undefined` when it exceeds `limit` bytes, does not end in time or
 * cannot be read without blocking (it is then left unread). A repeated call gives the same answer.
 */
export function readStdin(limit: number): Buffer | undefined {
  if (rpcNoStdin) return undefined;
  if (taken === undefined) {
    const fd = openInput();
    if (fd === undefined) return undefined;
    input = fd;
    taken = [];
    pull(fd, taken, limit, performance.now() + waitMs());
  }
  return ended && size <= limit ? Buffer.concat(taken, size) : undefined;
}

/** Whether some of standard input was read, so that Python needs `feedStdin`. */
export const stdinTaken = (): boolean => taken !== undefined;

/**
 * Gives `child` all of `data` and ends its input. `end(data)` is a separate `write` and `end` because
 * scriptc lowers the whole engine a second time for it (see `tooling/native-build-lowering.ts`).
 */
export function giveStdin(child: ChildProcess, data: Buffer): void {
  if (data.length > 0) child.stdin?.write(data);
  child.stdin?.end();
}

/** Gives `child` the bytes read here and then, as they arrive, the rest of standard input. */
export function feedStdin(child: ChildProcess): void {
  const sink = child.stdin;
  if (sink === null) return;
  let timer: NodeJS.Timeout | undefined;
  let open = true;
  const close = (): void => {
    if (!open) return;
    open = false;
    clearTimeout(timer);
    const fd = input;
    input = 0;
    if (fd !== 0) closeSync(fd);
  };
  // Python closed its input: the rest has no reader.
  sink.on("error", close);
  const head = Buffer.concat(taken ?? [], size);
  if (ended) {
    giveStdin(child, head);
    return;
  }
  const step = (): void => {
    if (!open) return;
    const chunk = next(input);
    if (chunk === undefined) timer = setTimeout(step, POLL_MS);
    else if (chunk.length > 0) give(chunk);
    else {
      close();
      sink.end();
    }
  };
  // A full pipe waits for its reader, so that no more than one block is held here.
  const give = (chunk: Buffer): void => {
    if (sink.write(chunk)) setImmediate(step);
    else sink.once("drain", step);
  };
  // A writer that stays open must not keep the engine running after Python.
  child.once("exit", close);
  child.once("error", close);
  if (head.length > 0) give(head);
  else step();
}
