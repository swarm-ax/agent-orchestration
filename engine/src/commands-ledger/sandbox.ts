import { lstatSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { deferNow, type LedgerEnv } from "./types.ts";

/** Only a clean ENOENT proves absence: a dangling link, ENOTDIR or an unreadable path is not. */
function isAbsent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/**
 * The oracle reads assets.yaml, the plans directory and the ledger (and its segments) next to it
 * before it decides anything. Only a sandbox where none of them exists has one fixed outcome, so
 * anything present, linked or unreadable defers.
 */
export function requireEmptySandbox(env: LedgerEnv): void {
  const assets = resolve(env.cwd, env.assetsPath);
  const home = dirname(assets);
  if (!isAbsent(assets)) deferNow("assets present or unreadable");
  if (isAbsent(home)) return;
  if (!lstatSync(home).isDirectory()) deferNow("assets directory is a link or file");
  let names: string[];
  try {
    names = readdirSync(home);
  } catch {
    return deferNow("assets directory unreadable");
  }
  if (names.some((name) => name === "plans" || name.startsWith("ledger")))
    deferNow("plans or ledger present");
}

/** A path argument the oracle expands with `~`; only a plain, clearly absent path is decided. */
export function isMissingPath(env: LedgerEnv, path: string): boolean {
  return !path.startsWith("~") && isAbsent(resolve(env.cwd, path));
}
