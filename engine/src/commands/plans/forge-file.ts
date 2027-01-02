// Where `.forge-states.json` lives, how it is read and how it is replaced under the SQLite
// lock that Python's writers take too.

import { strictUtf8 } from "../../backlog/source-json.ts";
import { readRegularFile, statSync } from "../../regular-file.ts";
import { writeAtomic } from "../board/snapshot.ts";
import { JsonDecodeError } from "../landing/forge/errors.ts";
import { pyDumps } from "../landing/forge/executable.ts";
import { isDict, pyJsonLoads, pyJsonLoadsLenient } from "../landing/forge/py-json.ts";
import type { PyObject } from "../landing/forge/py-json.ts";
import { holdingLockDb } from "../shared/lock-db.ts";
import { Deferral, deferNow } from "../shared/result.ts";
import { forgeCachePath } from "../shared/sandbox.ts";
import { EMPTY, type ForgeContext } from "./forge-gh.ts";

export function cachePath(ctx: ForgeContext): string {
  if (ctx.assetsPath.split("/").includes(".."))
    return deferNow("Python resolves `..` in the assets path after links");
  return forgeCachePath(ctx.cwd, ctx.assetsPath);
}

/** `_read_forge_cache`: absent, unreadable, corrupt JSON or non-object roots read as `{}`. */
export function readCache(path: string): PyObject {
  try {
    if (!statSync(path).isFile()) return EMPTY;
    const cache = pyJsonLoadsLenient(strictUtf8(readRegularFile(path)));
    return isDict(cache) ? cache : EMPTY;
  } catch (error) {
    // Python catches `OSError` and `ValueError` (bad UTF-8 or JSON).
    if (
      error instanceof JsonDecodeError ||
      error instanceof TypeError ||
      error instanceof Deferral ||
      (error instanceof Error && "code" in error)
    )
      return EMPTY;
    throw error;
  }
}

/** `_read_forge_cache` under the lock, which never defers: what Python reads as `{}` is empty.
 * `undefined` means a file only Python reads faithfully, so it is left alone. */
function latestCache(path: string): PyObject | undefined {
  try {
    if (!statSync(path).isFile()) return undefined;
    const cache = pyJsonLoads(strictUtf8(readRegularFile(path)), false, true);
    return isDict(cache) ? cache : EMPTY;
  } catch (error) {
    if (error instanceof Deferral) return undefined;
    // Python's `OSError` and `ValueError` (bad JSON or UTF-8).
    if (error instanceof JsonDecodeError || (error instanceof Error && "code" in error))
      return EMPTY;
    throw error;
  }
}

/** Change and replace the cache under its SQLite lock; `change` returns nothing to skip and must
 * not defer. `check` holds every cache defer and runs before the lock, so a cache it rejects
 * leaves no lock file behind. False means the cache could not be replaced. */
export function updateCache(
  path: string,
  check: () => unknown,
  change: (latest: PyObject) => PyObject | undefined,
): boolean {
  check();
  return holdingLockDb(`${path}.lock.sqlite`, () => {
    const latest = latestCache(path);
    if (latest === undefined) return false;
    const next = change(latest);
    return next === undefined || writeAtomic(path, `${pyDumps(next)}\n`);
  });
}
