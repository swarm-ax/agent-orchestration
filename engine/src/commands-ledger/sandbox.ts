import { dirname, resolve } from "node:path";

import { isAbsent, requireNoAssetsOrLedger } from "../commands/shared/sandbox.ts";
import type { LedgerEnv } from "./types.ts";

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
