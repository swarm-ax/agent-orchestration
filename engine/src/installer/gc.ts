import { lstatSync, readdirSync, readlinkSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { STAGE_PREFIX } from "./files.ts";
import { isVersion } from "./manifest.ts";

const HOUR_MS = 3_600_000;
const RECENT_RELEASES = 2;
const ENTRY = pythonRegex("\\A[a-z0-9]+(?:-[a-z0-9]+){1,2}-[0-9a-f]{12}\\Z");

export type GcReport = { removed: string[]; kept: string[]; ignored: string[] };

export function currentLink(cache: string): string | undefined {
  const current = join(cache, "current");
  const found = lstatSync(current, { throwIfNoEntry: false });
  if (found === undefined) return undefined;
  const link = found.isSymbolicLink() ? readlinkSync(current) : "";
  const [version = "", entry = "", ...rest] = link.split("/");
  if (isVersion(version) && ENTRY.test(entry) && rest.length === 0) return link;
  throw new Error(`${current} is not a link this installer wrote; move it away and rerun`);
}

const isStale = (name: string, modified: number, now: number): boolean =>
  name.startsWith(STAGE_PREFIX) && now - modified > HOUR_MS;

function sweepStaged(dir: string, now: number, dryRun: boolean, removed: string[]): void {
  const { atime, mtime } = lstatSync(dir);
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const found = lstatSync(path);
    if (found.isDirectory() || !isStale(name, found.mtimeMs, now)) continue;
    removed.push(path);
    if (dryRun) continue;
    rmSync(path);
    utimesSync(dir, atime, mtime);
  }
}

/** The last change of a release (stale staged files do not count), or `NaN` for a foreign one. */
function inspectRelease(dir: string, now: number): number {
  let modified = lstatSync(dir).mtimeMs;
  for (const name of readdirSync(dir)) {
    const entry = join(dir, name);
    if (!ENTRY.test(name) || !lstatSync(entry).isDirectory()) return Number.NaN;
    modified = Math.max(modified, lstatSync(entry).mtimeMs);
    for (const file of readdirSync(entry)) {
      const found = lstatSync(join(entry, file));
      const known = file === "orch" || file === "orch.verified" || file.startsWith(STAGE_PREFIX);
      if (!known || !found.isFile()) return Number.NaN;
      if (!isStale(file, found.mtimeMs, now)) modified = Math.max(modified, found.mtimeMs);
    }
  }
  return modified;
}

export function collectGarbage(cache: string, now: number, dryRun = false): GcReport {
  const report: GcReport = { removed: [], kept: [], ignored: [] };
  const active = currentLink(cache)?.split("/")[0];
  sweepStaged(cache, now, dryRun, report.removed);
  const releases: { name: string; modified: number }[] = [];
  for (const name of readdirSync(cache).filter(isVersion)) {
    const dir = join(cache, name);
    const modified = lstatSync(dir).isDirectory() ? inspectRelease(dir, now) : Number.NaN;
    if (!Number.isNaN(modified))
      for (const entry of readdirSync(dir))
        sweepStaged(join(dir, entry), now, dryRun, report.removed);
    if (name === active) report.kept.push(name);
    else if (Number.isNaN(modified)) report.ignored.push(name);
    else releases.push({ name, modified });
  }
  releases.sort((a, b) => b.modified - a.modified);
  for (const [index, { name, modified }] of releases.entries()) {
    if (index < RECENT_RELEASES || now - modified < 24 * HOUR_MS) {
      report.kept.push(name);
      continue;
    }
    if (!dryRun) rmSync(join(cache, name), { recursive: true });
    report.removed.push(join(cache, name));
  }
  return report;
}
