// Watches what a command reads from one ledger segment, and can write to the ledger mid-read.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

/** Calls `onRead` after each read of the file `path` names at that moment, with the bytes read. */
export function watchReads<T>(path: string, onRead: (bytes: number) => void, run: () => T): T {
  const real = fs.readSync;
  const watched = (...args: Parameters<typeof real>): number => {
    const bytes = real(...args);
    const [open, named] = [fs.fstatSync(args[0]), fs.statSync(path, { throwIfNoEntry: false })];
    if (open.ino === named?.ino && open.dev === named.dev) onRead(bytes);
    return bytes;
  };
  fs.readSync = watched as typeof real;
  syncBuiltinESMExports();
  try {
    return run();
  } finally {
    fs.readSync = real;
    syncBuiltinESMExports();
  }
}

/** Moves the clock past the two seconds in which a new archive's stamp is not trusted. */
export function settledClock<T>(run: () => T): T {
  const real = Date.now;
  Date.now = () => real() + 10_000;
  try {
    return run();
  } finally {
    Date.now = real;
  }
}
