import { lstatSync, readdirSync } from "node:fs";
import { dirname } from "node:path";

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

/** Assets file, plans directory and ledger (and its segments) must all be absent; else defer. */
export function requireNoAssetsOrLedger(assets: string): void {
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
  if (names.some((name) => name === "plans" || name.startsWith("ledger")))
    deferNow("plans or ledger present");
}
