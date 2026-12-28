// Where `.forge-states.json` lives, how it is read and how it is replaced under its SQLite
// lock. Python writers still take `flock` on `<cache>.lock`, so every writer of this file has to
// move to the engine in one release.
import { readFileSync, statSync } from "node:fs";

import { strictUtf8 } from "../../backlog/source-json.ts";
import { writeAtomic } from "../board/snapshot.ts";
import { JsonDecodeError } from "../landing/forge/errors.ts";
import { pyDumps } from "../landing/forge/executable.ts";
import { isDict, pyJsonLoads } from "../landing/forge/py-json.ts";
import type { PyJson, PyObject } from "../landing/forge/py-json.ts";
import { holdingLockDb } from "../shared/lock-db.ts";
import { deferNow } from "../shared/result.ts";
import { forgeCachePath, isAbsent } from "../shared/sandbox.ts";
import { EMPTY, type ForgeContext } from "./forge-gh.ts";

export function cachePath(ctx: ForgeContext): string {
  if (ctx.assetsPath.split("/").includes(".."))
    return deferNow("Python resolves `..` in the assets path after links");
  return forgeCachePath(ctx.cwd, ctx.assetsPath);
}

/** An absent file is an empty cache; one Python would discard or block on defers. */
export function readCache(path: string): PyObject {
  let text: string;
  try {
    if (!statSync(path).isFile()) return deferNow("forge cache is not a regular file");
    text = strictUtf8(readFileSync(path));
  } catch (error) {
    // ENOENT with something at the path is a dangling link, which is not an empty cache.
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && isAbsent(path)) return EMPTY;
    if (error instanceof Error && "code" in error) return deferNow("forge cache is unreadable");
    throw error;
  }
  let cache: PyJson;
  try {
    cache = pyJsonLoads(text);
  } catch (error) {
    if (error instanceof JsonDecodeError) return deferNow("forge cache is not JSON");
    throw error;
  }
  return isDict(cache) ? cache : deferNow("forge cache is not a JSON object");
}

/** Change and replace the cache under its SQLite lock; `change` returns nothing to skip. `read`
 * runs before the lock too, so a cache it rejects leaves no lock file behind. */
export function updateCache(
  path: string,
  read: () => PyObject,
  change: (latest: PyObject) => PyObject | undefined,
): void {
  read();
  holdingLockDb(`${path}.lock.sqlite`, () => {
    const next = change(read());
    if (next !== undefined && !writeAtomic(path, `${pyDumps(next)}\n`))
      deferNow("forge cache is not writable");
  });
}
