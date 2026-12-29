// Where `.forge-states.json` lives, how it is read and how it is replaced under the SQLite
// lock that Python's writers take too.

import { strictUtf8 } from "../../backlog/source-json.ts";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readDescriptor,
  readSync,
  statSync,
} from "../../regular-file.ts";
import { writeAtomic } from "../board/snapshot.ts";
import { JsonDecodeError } from "../landing/forge/errors.ts";
import { pyDumps } from "../landing/forge/executable.ts";
import { isDict, isList, pyJsonLoadsLenient } from "../landing/forge/py-json.ts";
import type { PyJson, PyObject } from "../landing/forge/py-json.ts";
import { holdingLockDb } from "../shared/lock-db.ts";
import { Deferral, deferNow } from "../shared/result.ts";
import { forgeCachePath, isAbsent } from "../shared/sandbox.ts";
import { EMPTY, type ForgeContext } from "./forge-gh.ts";

const NO_WAIT = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const MAX_CACHE_DEPTH = 512;
const DEEP_CACHE_REASON = "forge cache nests too deep for safe processing";

type CacheBytes =
  | { kind: "absent" }
  | { kind: "file"; bytes: Buffer }
  | { kind: "defer"; reason: string };

type CacheState = { kind: "ok"; cache: PyObject } | { kind: "defer"; reason: string };

export function cachePath(ctx: ForgeContext): string {
  if (ctx.assetsPath.split("/").includes(".."))
    return deferNow("Python resolves `..` in the assets path after links");
  return forgeCachePath(ctx.cwd, ctx.assetsPath);
}

function classifyOpenError(path: string, error: unknown): CacheBytes {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT")
    return isAbsent(path)
      ? { kind: "absent" }
      : { kind: "defer", reason: "forge cache is unreadable" };
  if (code === "ELOOP") {
    try {
      statSync(path);
    } catch {
      return { kind: "defer", reason: "forge cache is unreadable" };
    }
    return { kind: "defer", reason: "forge cache is not a regular file" };
  }
  if (code === "EISDIR" || code === "ENXIO")
    return { kind: "defer", reason: "forge cache is not a regular file" };
  if (error instanceof Error && "code" in error)
    return { kind: "defer", reason: "forge cache is unreadable" };
  throw error;
}

function readBoundedFd(fd: number, size: number, limit: number): CacheBytes {
  if (size > limit) return { kind: "defer", reason: "backlog file needs Python" };
  // One byte more than declared: a pseudo-file reports size 0 yet still yields bytes.
  const bytes = Buffer.alloc(size + 1);
  let got = 0;
  for (let read = 1; read > 0 && got < bytes.length; got += read)
    read = readSync(fd, bytes, got, bytes.length - got, null);
  if (got > size) return { kind: "defer", reason: "backlog file needs Python" };
  return { kind: "file", bytes: bytes.subarray(0, got) };
}

/** Shared non-blocking classification of `.forge-states.json` on the opened descriptor. */
function classifyCacheFile(path: string, limit?: number): CacheBytes {
  let fd: number;
  try {
    fd = openSync(path, NO_WAIT);
  } catch (error) {
    return classifyOpenError(path, error);
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) return { kind: "defer", reason: "forge cache is not a regular file" };
    return limit === undefined
      ? { kind: "file", bytes: readDescriptor(fd) }
      : readBoundedFd(fd, info.size, limit);
  } catch (error) {
    if (error instanceof Error && "code" in error)
      return { kind: "defer", reason: "forge cache is unreadable" };
    throw error;
  } finally {
    closeSync(fd);
  }
}

/** Iterative container-depth guard so downstream recursive `pyDumps`/`sameItem`/`toPlainValue` never overflow the stack. */
function exceedsCacheDepth(root: PyJson, maxDepth: number): boolean {
  if (!isList(root) && !isDict(root)) return false;
  const stack: { value: PyJson; depth: number }[] = [{ value: root, depth: 1 }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;
    if (current.depth > maxDepth) return true;
    const next = current.depth + 1;
    if (isList(current.value)) {
      for (const item of current.value)
        if (isList(item) || isDict(item)) stack.push({ value: item, depth: next });
    } else if (isDict(current.value)) {
      current.value.forEach((item) => {
        if (isList(item) || isDict(item)) stack.push({ value: item, depth: next });
      });
    }
  }
  return false;
}

function parseCacheText(text: string): CacheState {
  try {
    const cache = pyJsonLoadsLenient(text);
    if (exceedsCacheDepth(cache, MAX_CACHE_DEPTH))
      return { kind: "defer", reason: DEEP_CACHE_REASON };
    return { kind: "ok", cache: isDict(cache) ? cache : EMPTY };
  } catch (error) {
    if (error instanceof JsonDecodeError) return { kind: "ok", cache: EMPTY };
    if (error instanceof Deferral) return { kind: "defer", reason: error.message };
    throw error;
  }
}

function parseCacheBytes(bytes: Uint8Array): CacheState {
  let text: string;
  try {
    text = strictUtf8(bytes);
  } catch {
    return { kind: "ok", cache: EMPTY };
  }
  return parseCacheText(text);
}

/** Parse forge cache JSON text with the shared depth and deferral classification. */
export function parseForgeCacheJson(text: string): PyObject {
  const result = parseCacheText(text);
  if (result.kind === "defer") return deferNow(result.reason);
  return result.cache;
}

function classifyCache(path: string): CacheState {
  const file = classifyCacheFile(path);
  if (file.kind === "absent") return { kind: "ok", cache: EMPTY };
  if (file.kind === "defer") return file;
  return parseCacheBytes(file.bytes);
}

/** Bounded raw read of `.forge-states.json` using the shared cache-file classification. */
export function readCacheBytes(path: string, limit: number): Uint8Array | undefined {
  const file = classifyCacheFile(path, limit);
  if (file.kind === "absent") return undefined;
  if (file.kind === "defer") return deferNow(file.reason);
  return file.bytes;
}

/** `_read_forge_cache`: absent, bad UTF-8, corrupt JSON or non-object roots read as `{}`.
 * Non-regular files, unreadable paths, and uncertain JSON limits defer cleanly. */
export function readCache(path: string): PyObject {
  const result = classifyCache(path);
  if (result.kind === "defer") return deferNow(result.reason);
  return result.cache;
}

/** `_read_forge_cache` under the lock, which never defers: shares `classifyCache` with `readCache`.
 * `undefined` means a file only Python decides faithfully, so it is left alone. */
function latestCache(path: string): PyObject | undefined {
  const result = classifyCache(path);
  return result.kind === "defer" ? undefined : result.cache;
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
