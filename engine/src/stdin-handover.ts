import { Buffer } from "node:buffer";
import { fstatSync, readSync } from "node:fs";

// Standard input that a command read before it left the call to Python. The bytes stay here, so that
// the dispatcher (`dispatcher.ts`) can give Python all of them in place of the emptied descriptor.
let taken: Buffer[] | undefined;
let size = 0;
let ended = false;

/** Reads until more than `limit` bytes are held or the input ends, as a blocking read would. */
function pull(chunks: Buffer[], limit: number): void {
  const block = Buffer.alloc(65_536);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (!ended && size <= limit) {
    let count = 0;
    try {
      count = readSync(0, block, 0, block.length, null);
    } catch (error) {
      // Node opens a pipe on fd 0 without blocking: wait for the writer.
      if (error instanceof Error && "code" in error && error.code === "EAGAIN") {
        Atomics.wait(pause, 0, 0, 2);
        continue;
      }
      // Any other failure ends the input; Python then judges what arrived.
    }
    ended = count === 0;
    size += count;
    if (count > 0) chunks.push(Buffer.from(block.subarray(0, count)));
  }
}

/**
 * All of standard input, or `undefined` when it exceeds `limit` bytes or is not a pipe, socket or
 * regular file (a terminal or `/dev/null`, left unread). A repeated call gives the same bytes.
 */
export function readStdin(limit: number): Buffer | undefined {
  if (taken === undefined) {
    try {
      const info = fstatSync(0);
      if (!info.isFIFO() && !info.isSocket() && !info.isFile()) return undefined;
    } catch {
      return undefined;
    }
    taken = [];
  }
  pull(taken, limit);
  return size > limit ? undefined : Buffer.concat(taken, size);
}

/** What Python must be given as standard input: `undefined` when nothing was read from it. */
export function stdinForPython(): Buffer | undefined {
  if (taken === undefined) return undefined;
  pull(taken, Number.POSITIVE_INFINITY);
  return Buffer.concat(taken, size);
}
