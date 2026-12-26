import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../selection/types.ts";
import { CODEX_INVALID, CODEX_MISSING, rollout } from "./codex-input.ts";
import type { Fault, Json } from "./listing.ts";

const unusualPath = pythonRegex(String.raw`[^\x20-\x7e]`);

function pathInfo(path: string) {
  if (unusualPath.test(path)) deferNow("Codex path needs Python");
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return deferNow("Codex input access needs Python");
  }
}

function canonical(path: string): void {
  try {
    if (realpathSync(path) === path) return;
  } catch {
    return deferNow("Codex input access needs Python");
  }
  deferNow("Codex input link needs Python");
}

/** os.walk visits each directory's rollout names before the children, both in sorted order. */
function sessionFiles(root: string, files: Set<string>): void {
  const pending = [{ path: root, depth: 0 }];
  for (let folder = pending.pop(); folder !== undefined; folder = pending.pop()) {
    const { path, depth } = folder;
    if (depth > 100) deferNow("Codex sessions depth needs Python");
    let names: string[];
    try {
      names = readdirSync(path).sort();
    } catch {
      return deferNow("Codex sessions access needs Python");
    }
    const children: string[] = [];
    for (const name of names) {
      const entry = join(path, name);
      const stat = pathInfo(entry);
      if (stat === undefined) deferNow("Codex sessions entry disappeared");
      if (stat.isSymbolicLink()) deferNow("Codex input link needs Python");
      if (stat.isDirectory()) children.push(entry);
      else if (name.startsWith("rollout-") && name.endsWith(".jsonl")) files.add(entry);
    }
    for (const child of children.reverse()) pending.push({ path: child, depth: depth + 1 });
  }
}

type Listing = { rows: Json[]; notes: string[]; reach: "open" | undefined };

/** Discover all input paths before reading any rollout, as the Python adapter does. */
export function codexListing(paths: readonly string[]): Listing | Fault {
  const files = new Set<string>();
  let directory = false;
  for (const path of paths) {
    const stat = pathInfo(path);
    if (stat === undefined) return { fault: CODEX_MISSING };
    if (stat.isSymbolicLink()) deferNow("Codex input link needs Python");
    if (!stat.isFile() && !stat.isDirectory()) return { fault: CODEX_MISSING };
    canonical(path);
    if (stat.isDirectory()) {
      directory = true;
      sessionFiles(path, files);
    } else files.add(path);
  }
  const rows: Json[] = [];
  let skipped = 0;
  for (const path of files) {
    const row = rollout(path, true);
    if (row === undefined) skipped++;
    else rows.push(row);
  }
  if (rows.length === 0 && (files.size > 0 || !directory)) return { fault: CODEX_INVALID };
  const notes = skipped === 0 ? [] : [`skipped ${skipped} unreadable or invalid Codex rollout(s)`];
  return { rows, notes, reach: directory ? "open" : undefined };
}
