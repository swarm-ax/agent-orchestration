// `core._file_lock`, the lock of the landing files that are no lock database. Node only: the native
// compiler cannot pass a descriptor to flock(1).
import { spawnSync } from "node:child_process";
import { closeSync, fstatSync, openSync, statSync } from "node:fs";

import { Defer } from "../../review/report-text.ts";
import { PyOSError } from "./errors.ts";

/** One attempt: flock(1) takes the lock on the descriptor it inherits, which this process keeps until
 * the release. A file replaced meanwhile counts as held, so the caller tries again. */
export function holdFlock(path: string): (() => void) | undefined {
  let fd: number;
  try {
    fd = openSync(path, "a+");
  } catch (error) {
    throw new PyOSError(String(error));
  }
  const release = () => closeSync(fd);
  const { status } = spawnSync("/usr/bin/flock", ["-x", "-n", "3"], {
    stdio: ["ignore", "ignore", "ignore", fd],
    env: {},
  });
  const [held, now] = [fstatSync(fd), statSync(path, { throwIfNoEntry: false })];
  if (status === 0 && held.ino === now?.ino && held.dev === now.dev) return release;
  release();
  if (status !== 0 && status !== 1) throw new Defer("Python takes this landing lock with flock");
  return undefined;
}
