import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync, type Stats } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { deferNow } from "./result.ts";

/** Only a clean ENOENT proves absence: a dangling link, ENOTDIR or an unreadable path is not. */
export function isAbsent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** `_forge_cache_path`: the forge cache beside the real assets file. */
export const forgeCachePath = (cwd: string, assetsPath: string): string =>
  join(dirname(realPathOf(resolve(cwd, assetsPath))), ".forge-states.json");

/** Assets file, plans directory must be absent, as must the ledger unless its index was admitted. */
export function requireNoAssetsOrLedger(assets: string, indexed = false): void {
  if (!isAbsent(assets)) deferNow("assets present or unreadable");
  const home = dirname(assets);
  if (isAbsent(home)) return;
  if (!lstatSync(home).isDirectory()) deferNow("assets directory is a link or file");
  let names: string[];
  try {
    names = readdirSync(home);
  } catch {
    return deferNow("assets directory unreadable");
  }
  if (names.some((name) => name === "plans" || (!indexed && name.startsWith("ledger"))))
    deferNow("plans or ledger present");
}

/**
 * The plain file that opening `full` reads in the oracle, links followed as `os.path.realpath`
 * does, or `undefined` when no entry is there. A dangling link, a directory, a special file or
 * ENOTDIR defers: what Python does with those depends on the command.
 */
export function planTarget(full: string): string | undefined {
  let info: Stats;
  try {
    info = lstatSync(full);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return deferNow("plan unreadable for a reason other than absence");
  }
  if (info.isSymbolicLink()) {
    try {
      info = statSync(full);
    } catch {
      return deferNow("plan is a dangling link or unreadable");
    }
  }
  if (!info.isFile()) deferNow("plan is not a plain file");
  // `.native` follows a `..` inside a link target as Python does; Node before 26 drops it textually.
  const path = realpathSync.native(full);
  // Node reads a name that is not UTF-8 as U+FFFD, which would open another file.
  if (path.includes("\ufffd")) deferNow("plan path needs Python");
  return path;
}

/** Python `os.path.realpath` of a path whose tail does not exist yet. */
export function realPathOf(path: string): string {
  const tail: string[] = [];
  let head = resolve(path);
  while (isAbsent(head) && head !== dirname(head)) {
    tail.unshift(basename(head));
    head = dirname(head);
  }
  try {
    return join(realpathSync.native(head), ...tail);
  } catch {
    return deferNow("path cannot be resolved");
  }
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const isOsError = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  typeof (error as NodeJS.ErrnoException).code === "string";

function isSymlinkOrFalse(next: string): boolean {
  try {
    return lstatSync(next).isSymbolicLink();
  } catch (error) {
    if (isOsError(error)) return false;
    throw error;
  }
}

function readLinkOrNone(next: string): string | undefined {
  let raw: Buffer;
  try {
    raw = readlinkSync(next, { encoding: "buffer" });
  } catch (error) {
    if (isOsError(error)) return undefined;
    throw error;
  }
  try {
    return strictUtf8.decode(raw);
  } catch {
    return deferNow("path cannot be resolved");
  }
}

function pushTargetParts(rest: (string | null)[], target: string): void {
  const parts = target.split("/");
  for (let i = parts.length - 1; i >= 0; i--) rest.push(parts[i] ?? "");
}

/**
 * Python 3.14 `os.path.realpath(path, strict=False)` for POSIX paths: resolves symlinks
 * component-by-component before collapsing `..`, checks `lstat` before consulting the symlink
 * cache, ignores `OSError` (preserving the component), breaks symlink loops by keeping the loop
 * path and continuing with remaining segments, and defers on invalid UTF-8 symlink targets rather
 * than substituting U+FFFD.
 */
export function realPathLoose(filename: string): string {
  const rest: (string | null)[] = [];
  pushTargetParts(rest, filename);
  let path = "/";
  const seen = new Map<string, string | null>();
  while (rest.length > 0) {
    const name = rest.pop();
    if (name === undefined) break;
    if (name === null) {
      const link = rest.pop();
      if (typeof link === "string") seen.set(link, path);
      continue;
    }
    if (name === "" || name === ".") continue;
    if (name === "..") {
      path = path === "/" ? "/" : dirname(path);
      continue;
    }
    const next = path === "/" ? "/" + name : path + "/" + name;
    if (!isSymlinkOrFalse(next)) {
      path = next;
      continue;
    }
    const cached = seen.get(next);
    if (cached !== undefined) {
      path = cached ?? next;
      continue;
    }
    const target = readLinkOrNone(next);
    if (target === undefined) {
      path = next;
      continue;
    }
    if (target.startsWith("/")) path = "/";
    seen.set(next, null);
    rest.push(next, null);
    pushTargetParts(rest, target);
  }
  return path;
}
