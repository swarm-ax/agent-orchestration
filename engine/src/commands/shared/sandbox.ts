import { lstatSync, readdirSync, realpathSync, statSync, type Stats } from "node:fs";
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

/** `run()`, or `other` when it throws, as for a file or folder that cannot be read. */
export function orElse<T>(run: () => T, other: T): T {
  try {
    return run();
  } catch {
    return other;
  }
}

/** The names in the assets folder, or in another whose reason the caller gives. */
export const listed = (home: string, reason = "assets directory unreadable"): string[] =>
  orElse(() => readdirSync(home), undefined) ?? deferNow(reason);

/** Assets file, plans directory must be absent, as must the ledger unless its index was admitted. */
export function requireNoAssetsOrLedger(assets: string, indexed = false): void {
  if (!isAbsent(assets)) deferNow("assets present or unreadable");
  const home = dirname(assets);
  if (isAbsent(home)) return;
  if (!lstatSync(home).isDirectory()) deferNow("assets directory is a link or file");
  if (listed(home).some((name) => name === "plans" || (!indexed && name.startsWith("ledger"))))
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
