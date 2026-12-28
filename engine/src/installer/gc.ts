import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  rmSync,
  utimesSync,
} from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { STAGE_PREFIX } from "./files.ts";
import { isSha256, isVersion } from "./manifest.ts";

const HOUR_MS = 3_600_000;
const RECENT_RELEASES = 2;
const ENTRY = pythonRegex("\\A[a-z0-9]+(?:-[a-z0-9]+){1,2}-[0-9a-f]{12}\\Z");
/** The launcher stores the signed Node bundle, in a `node-bundle-<sha12>` entry, as `orch.mjs`. */
const ENGINE_FILES = new Set(["orch", "orch.verified", "orch.mjs", "orch.mjs.verified"]);
/** The launcher records the skill folder that installed a release in `skill.XXXXXXXX`. */
const RECORD = "skill.";
/** The launcher records the signed engine of a skill folder in `<cache>/identity-<fingerprint>`. */
const IDENTITY_PREFIX = "identity-";
const IDENTITY_BYTES = 16 * 1024;
const RECORD_BYTES = 4096;
const PINS_BYTES = 1 << 20;
const FOLDER_LINE = pythonRegex("\\A/[^\\n\\x00]*\\n\\Z");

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

/** A regular file of at most `limit` bytes, opened without blocking on a FIFO. */
function readSmall(path: string | Buffer, limit: number, flags: number): Buffer | undefined {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | flags);
  try {
    if (!fstatSync(fd).isFile()) return undefined;
    const buffer = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = readSync(fd, buffer, size, buffer.length - size, size);
      if (read === 0) break;
      size += read;
    }
    return size <= limit ? buffer.subarray(0, size) : undefined;
  } finally {
    closeSync(fd);
  }
}

const isBlank = (line: string, at: number): boolean =>
  line.charCodeAt(at) === 32 || line.charCodeAt(at) === 9;

/** Splits a line like `read -r version target sha` in one pass: blanks separate, the rest is `sha`. */
function splitRow(line: string): [string, string, string] {
  let at = 0;
  const field = (): string => {
    while (at < line.length && isBlank(line, at)) at++;
    const start = at;
    while (at < line.length && !isBlank(line, at)) at++;
    return line.slice(start, at);
  };
  const version = field();
  const target = field();
  while (at < line.length && isBlank(line, at)) at++;
  let end = line.length;
  while (end > at && isBlank(line, end - 1)) end--;
  return [version, target, line.slice(at, end)];
}

/** The version and SHA-256 of the first row for `target`; the launcher stops there, valid or not. */
function firstRow(text: string, target: string): string[] | undefined {
  // `read` drops a last line that has no newline.
  for (const line of text.split("\n").slice(0, -1)) {
    const [version, found, sha256] = splitRow(line);
    if (found === target) return [version, sha256];
  }
  return undefined;
}

/** Whether the skill folder a record names still exists and pins `<version>/<entry>`, as the launcher reads it. */
function pinnedBy(record: string, version: string, entry: string): boolean {
  try {
    const bytes = readSmall(record, RECORD_BYTES, constants.O_NOFOLLOW) ?? Buffer.alloc(0);
    // One char per byte: the folder name is not necessarily UTF-8, and the path below keeps its bytes.
    if (!FOLDER_LINE.test(bytes.toString("latin1"))) return false;
    // The kernel resolves the path, links and `..` included, exactly as the launcher's `read` does
    // (global skill installs are links; `join` or `realpath` would resolve `link/..` differently on
    // some Node versions). A followed link can only make collection keep a release.
    const path = Buffer.concat([bytes.subarray(0, -1), Buffer.from("/scripts/engine.txt")]);
    const pins = readSmall(path, PINS_BYTES, 0)?.toString("utf8") ?? "";
    const [pinned, sha256 = ""] = firstRow(pins, entry.slice(0, -13)) ?? [];
    return pinned === version && isSha256(sha256) && sha256.startsWith(entry.slice(-12));
  } catch {
    return false;
  }
}

/** Parses `<version> <target> <sha256> <source_hash>` lines from one `identity-*` record. */
function parseIdentityRecord(bytes: Buffer): string[] | undefined {
  const entries: string[] = [];
  // `read` drops a last line that has no newline.
  for (const line of bytes.toString("utf8").split("\n").slice(0, -1)) {
    if (line === "") continue;
    const parts = line.split(" ");
    if (parts.length !== 4) return undefined;
    const [version = "", target = "", sha = "", sourceHash = ""] = parts;
    const entry = `${target}-${sha.slice(0, 12)}`;
    if (!isVersion(version) || !isSha256(sha) || !isSha256(sourceHash) || !ENTRY.test(entry))
      return undefined;
    entries.push(`${version}/${entry}`);
  }
  return entries;
}

/** `<version>/<target>-<sha12>` entries protected by valid `<cache>/identity-*` regular files. */
function identityEntries(cache: string): Set<string> {
  const protectedEntries = new Set<string>();
  for (const name of readdirSync(cache)) {
    if (!name.startsWith(IDENTITY_PREFIX)) continue;
    const path = join(cache, name);
    try {
      if (lstatSync(path, { throwIfNoEntry: false })?.isFile() !== true) continue;
      const bytes = readSmall(path, IDENTITY_BYTES, constants.O_NOFOLLOW);
      const parsed = bytes === undefined ? undefined : parseIdentityRecord(bytes);
      if (parsed === undefined) continue;
      for (const ref of parsed) protectedEntries.add(ref);
    } catch {
      continue;
    }
  }
  return protectedEntries;
}

type Inspected = { modified: number; pinned: boolean };

/** The last change of a release (stale staged files do not count), or `undefined` for a foreign one. */
function inspectRelease(
  dir: string,
  version: string,
  now: number,
  protectedEntries: ReadonlySet<string>,
): Inspected | undefined {
  const release = { modified: lstatSync(dir).mtimeMs, pinned: false };
  for (const name of readdirSync(dir)) {
    const entry = join(dir, name);
    if (!ENTRY.test(name) || !lstatSync(entry).isDirectory()) return undefined;
    if (protectedEntries.has(`${version}/${name}`)) release.pinned = true;
    release.modified = Math.max(release.modified, lstatSync(entry).mtimeMs);
    for (const file of readdirSync(entry)) {
      const found = lstatSync(join(entry, file));
      const record = file.startsWith(RECORD);
      const known = ENGINE_FILES.has(file) || file.startsWith(STAGE_PREFIX);
      if (!(known || record) || !found.isFile()) return undefined;
      if (!isStale(file, found.mtimeMs, now))
        release.modified = Math.max(release.modified, found.mtimeMs);
      if (record && !release.pinned) release.pinned = pinnedBy(join(entry, file), version, name);
    }
  }
  return release;
}

export type GcOptions = {
  /** The release just installed. */
  keep?: string;
  /** Runs before the last check of a release about to be deleted (a test seam). */
  beforeRemove?: (dir: string) => void;
};

/**
 * Keeps `current`, `keep`, releases a recorded skill folder or `identity-*` record still
 * references, the 2 most recent others and any release changed in the last 24 hours.
 */
export function collectGarbage(
  cache: string,
  now: number,
  dryRun = false,
  { keep, beforeRemove }: GcOptions = {},
): GcReport {
  const report: GcReport = { removed: [], kept: [], ignored: [] };
  const active = currentLink(cache)?.split("/")[0];
  sweepStaged(cache, now, dryRun, report.removed);
  const protectedEntries = identityEntries(cache);
  const releases: ({ name: string } & Inspected)[] = [];
  for (const name of readdirSync(cache).filter(isVersion)) {
    const dir = join(cache, name);
    const found = lstatSync(dir).isDirectory()
      ? inspectRelease(dir, name, now, protectedEntries)
      : undefined;
    if (found !== undefined)
      for (const entry of readdirSync(dir))
        sweepStaged(join(dir, entry), now, dryRun, report.removed);
    if (name === active || name === keep) report.kept.push(name);
    else if (found === undefined) report.ignored.push(name);
    else releases.push({ name, ...found });
  }
  releases.sort((a, b) => b.modified - a.modified);
  for (const [index, { name, modified, pinned }] of releases.entries()) {
    if (pinned || index < RECENT_RELEASES || now - modified < 24 * HOUR_MS) {
      report.kept.push(name);
      continue;
    }
    const dir = join(cache, name);
    beforeRemove?.(dir);
    // A launcher outside the install lock may have recorded a pin or identity since the first look.
    if (inspectRelease(dir, name, now, identityEntries(cache))?.pinned !== false) {
      report.kept.push(name);
      continue;
    }
    if (!dryRun) rmSync(dir, { recursive: true });
    report.removed.push(dir);
  }
  return report;
}
