// `core._file_lock`, the lock Python takes with `fcntl.flock` on a file that is no lock database. Node
// only: the native compiler cannot pass an open file to flock(1).
import { spawnSync } from "node:child_process";
import { accessSync, closeSync, constants, fstatSync, openSync, statSync } from "node:fs";
import { dirname } from "node:path";

import { Defer } from "../../review/report-text.ts";
import { PyOSError } from "./errors.ts";

export const flock = "/usr/bin/flock";
const { O_APPEND, O_RDWR, W_OK, X_OK } = constants;

/** `work`, with an error of the system as the `OSError` that Python's callers catch. */
function system<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw new PyOSError(String(error));
  }
}

/** `open(path, "a+b")`. Without `create`, a file that is not there but could be made is `undefined`. */
function openLock(path: string, create: boolean): number | undefined {
  if (create) return system(() => openSync(path, "a+"));
  try {
    return openSync(path, O_RDWR | O_APPEND);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new PyOSError(String(error));
    system(() => {
      accessSync(dirname(path), W_OK | X_OK);
    });
    return undefined;
  }
}

/**
 * Waits without a limit, as Python does, and gives the release. Without `create` it makes no file:
 * nobody holds a lock file that is not there.
 */
export function holdFile(path: string, create: boolean): () => void {
  const unable = "Python takes this landing lock with flock";
  try {
    accessSync(flock, X_OK);
  } catch {
    throw new Defer(unable);
  }
  for (;;) {
    const fd = openLock(path, create);
    if (fd === undefined) return () => undefined;
    let held = false;
    try {
      // Python cannot seek in a pipe, so it cannot open one for appending and reading.
      if (fstatSync(fd).isFIFO()) throw new PyOSError("File or stream is not seekable.");
      // flock(1) locks the open file that it inherits. Node keeps the lock until it closes the file.
      const { status } = spawnSync(flock, ["-x", "3"], {
        stdio: ["ignore", "ignore", "ignore", fd],
        env: {},
      });
      if (status !== 0) throw new Defer(unable);
      const mine = fstatSync(fd);
      const now = system(() => statSync(path, { throwIfNoEntry: false }));
      // Lock again when the file was replaced while this process waited.
      held = mine.ino === now?.ino && mine.dev === now.dev;
      if (held) return () => closeSync(fd);
    } finally {
      if (!held) closeSync(fd);
    }
  }
}
