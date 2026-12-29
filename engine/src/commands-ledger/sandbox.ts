import { statSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { isAbsent, requireNoAssetsOrLedger } from "../commands/shared/sandbox.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

export { isAbsent };

/**
 * The oracle reads assets.yaml, the plans directory and the ledger (and its segments) next to it
 * before it decides anything. Only a sandbox where none of them exists has one fixed outcome, so
 * anything present, linked or unreadable defers.
 */
export function requireEmptySandbox(env: LedgerEnv): string {
  const assets = resolve(env.cwd, env.assetsPath);
  requireNoAssetsOrLedger(assets);
  return dirname(assets);
}

/** A path argument the oracle expands with `~`; only a plain, clearly absent path is decided. */
export function isMissingPath(env: LedgerEnv, path: string): boolean {
  return !path.startsWith("~") && isAbsent(resolve(env.cwd, path));
}

/** `resolve` drops `x/..` as text; the oracle opens the path, where `x` may be a link or absent. */
export const climbs = (path: string): boolean => path.split("/").includes("..");

/** True when a directory flag names a missing or non-directory path; `~`, `..`, and I/O errors defer. */
export function isInvalidDir(env: LedgerEnv, dir: string, label: string): boolean {
  if (dir === "") return false;
  if (dir.startsWith("~") || climbs(dir)) deferNow(`${label} needs Python`);
  try {
    return !statSync(resolve(env.cwd, dir)).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return true;
    return deferNow(`${label} unreadable`);
  }
}
