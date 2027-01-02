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

function linkTargetOrNone(next: string): string | undefined {
  let isLink = false;
  try {
    isLink = lstatSync(next).isSymbolicLink();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") return deferNow("path cannot be resolved");
  }
  if (!isLink) return undefined;
  try {
    return readlinkSync(next);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    return deferNow("path cannot be resolved");
  }
}

function joinRealPath(
  base: string,
  rest: string,
  seen: Map<string, string | null>,
): [string, boolean] {
  let path = base;
  let remaining = rest;
  if (remaining.startsWith("/")) {
    path = "/";
    remaining = remaining.slice(1);
  }
  while (remaining !== "") {
    const slash = remaining.indexOf("/");
    const name = slash < 0 ? remaining : remaining.slice(0, slash);
    remaining = slash < 0 ? "" : remaining.slice(slash + 1);
    if (name === "" || name === ".") continue;
    if (name === "..") {
      path = path === "/" ? "/" : dirname(path);
      continue;
    }
    const next = path === "/" ? "/" + name : path + "/" + name;
    const target = linkTargetOrNone(next);
    if (target === undefined) {
      path = next;
      continue;
    }
    if (seen.has(next)) {
      const cached = seen.get(next);
      if (cached !== null && cached !== undefined) {
        path = cached;
        continue;
      }
      return [next, false];
    }
    seen.set(next, null);
    const [resolved, ok] = joinRealPath(path, target, seen);
    if (!ok) return [remaining === "" ? resolved : resolved + "/" + remaining, false];
    seen.set(next, resolved);
    path = resolved;
  }
  return [path, true];
}

/**
 * Python `os.path.realpath(path, strict=False)` for POSIX paths: resolves symlinks
 * component-by-component before collapsing `..` and tolerates missing targets / dangling links.
 */
export function realPathLoose(path: string): string {
  const [resolved] = joinRealPath("/", path, new Map());
  return resolved;
}
