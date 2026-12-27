import { lstatSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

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
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? ""))
      return undefined;
    return deferNow("Codex input access needs Python");
  }
}

/** Python realpath follows a link before processing the target's parent segments. */
function canonical(path: string): string {
  let root = "/",
    hops = 0;
  const pending = path.split("/").reverse();
  for (let part = pending.pop(); part !== undefined; part = pending.pop()) {
    if (part === "..") root = dirname(root);
    else if (part !== "" && part !== ".") {
      const next = join(root, part);
      if (pathInfo(next)?.isSymbolicLink() !== true) root = next;
      else {
        if (++hops > 40) return deferNow("Codex input access needs Python");
        let target: string;
        try {
          target = readlinkSync(next);
        } catch {
          return deferNow("Codex input access needs Python");
        }
        if (target.startsWith("/")) root = "/";
        for (const segment of target.split("/").reverse()) pending.push(segment);
      }
    }
  }
  return root;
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
      if (stat.isSymbolicLink()) {
        // os.walk never descends into a directory link within a sessions tree.
        try {
          if (statSync(entry, { throwIfNoEntry: false })?.isDirectory() === true) continue;
        } catch {
          return deferNow("Codex input access needs Python");
        }
      }
      if (stat.isDirectory()) children.push(entry);
      else if (name.startsWith("rollout-") && name.endsWith(".jsonl")) files.add(canonical(entry));
    }
    for (const child of children.reverse()) pending.push({ path: child, depth: depth + 1 });
  }
}

type Listing = { rows: Json[]; notes: string[]; reach: "open" | undefined };

/** Discover all input paths before reading any rollout, as the Python adapter does. */
export function codexListing(paths: readonly string[]): Listing | Fault {
  const files = new Set<string>();
  let directory = false;
  for (const input of paths) {
    const path = canonical(input);
    const stat = pathInfo(path);
    if (stat === undefined) return { fault: CODEX_MISSING };
    if (!stat.isFile() && !stat.isDirectory()) return { fault: CODEX_MISSING };
    if (stat.isDirectory()) {
      directory = true;
      sessionFiles(path, files);
    } else files.add(path);
  }
  const rows: Json[] = [];
  let skipped = 0;
  for (const path of files) {
    const row = pathInfo(path) === undefined ? undefined : rollout(path, true);
    if (row === undefined) skipped++;
    else rows.push(row);
  }
  if (rows.length === 0 && (files.size > 0 || !directory)) return { fault: CODEX_INVALID };
  const notes = skipped === 0 ? [] : [`skipped ${skipped} unreadable or invalid Codex rollout(s)`];
  return { rows, notes, reach: directory ? "open" : undefined };
}
