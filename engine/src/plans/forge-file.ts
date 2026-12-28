// Where `.forge-states.json` lives, how it is read and how it is replaced under its SQLite
// lock. Python writers still take `flock` on `<cache>.lock`, so every writer of this file has to
// move to the engine in one release.
import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { writeAtomic } from "../commands/board/snapshot.ts";
import { JsonDecodeError } from "../commands/landing/forge/errors.ts";
import { pyDumps } from "../commands/landing/forge/executable.ts";
import { isDict, pyJsonLoads } from "../commands/landing/forge/py-json.ts";
import type { PyJson, PyObject } from "../commands/landing/forge/py-json.ts";
import { holdingLockDb } from "../commands/shared/lock-db.ts";
import { deferNow } from "../commands/shared/result.ts";
import { realPathOf } from "../commands/shared/sandbox.ts";
import { EMPTY, type ForgeContext } from "./forge-gh.ts";

export function cachePath(ctx: ForgeContext): string {
  if (ctx.assetsPath.split("/").includes(".."))
    return deferNow("Python resolves `..` in the assets path after links");
  return join(dirname(realPathOf(resolve(ctx.cwd, ctx.assetsPath))), ".forge-states.json");
}

/** An absent file is an empty cache; one Python would discard or block on defers. */
export function readCache(path: string): PyObject {
  let text: string;
  try {
    if (!statSync(path).isFile()) return deferNow("forge cache is not a regular file");
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return EMPTY;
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

/** Read, change and replace the cache under its SQLite lock; `change` returns nothing to skip. */
export function updateCache(
  path: string,
  change: (latest: PyObject) => PyObject | undefined,
): void {
  holdingLockDb(`${path}.lock.sqlite`, () => {
    const next = change(readCache(path));
    if (next !== undefined && !writeAtomic(path, `${pyDumps(next)}\n`))
      deferNow("forge cache is not writable");
  });
}
