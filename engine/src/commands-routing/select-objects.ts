import { lstatSync, readdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { RACY_NS, type ReadJournal } from "../commands/review/entry-e1.ts";
import type { Git } from "../commands/review/refs.ts";
import { conflictDefer, deferNow } from "./types.ts";

// Bounded per-path loose-object tracking avoids racy-timestamp false defers from unrelated
// commits touching objects/<2-hex>, while still capping lstat work at commit time.
export const MAX_MISSING_OBJECTS = 1024;

const missing = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) === undefined;

// A pack can arrive without moving a ref. Capture the listing before asking Git about
// the first object, so a concurrent repack cannot become our baseline after a miss.
type PackStamp = { names: string[]; tags: bigint[] };

function packStamp(dir: string): PackStamp | undefined {
  const pack = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
  if (pack === undefined) return { names: [], tags: [] };
  if (!pack.isDirectory()) return undefined;
  const entries = readdirSync(dir);
  if (entries.length > 64) return undefined;
  const cutoff = BigInt(Date.now()) * 1_000_000n - RACY_NS;
  if (pack.ctimeNs > cutoff) return undefined;
  const tags = [pack.dev, pack.ino, pack.ctimeNs];
  for (const name of entries.sort()) {
    const s = lstatSync(dir + "/" + name, { bigint: true });
    if (s.isSymbolicLink()) return undefined;
    if ((name.endsWith(".idx") || name === "multi-pack-index") && s.ctimeNs > cutoff)
      return undefined;
    tags.push(s.mode, s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs);
  }
  return { names: entries, tags };
}

export function objectProbe(
  git: Git,
  env: Readonly<Record<string, string | undefined>>,
  journal: ReadJournal,
): (oid: string) => boolean {
  const ordinary = () =>
    env.GIT_OBJECT_DIRECTORY === undefined && env.GIT_ALTERNATE_OBJECT_DIRECTORIES === undefined;
  if (!ordinary()) deferNow("alternate Git object environment");
  const result = git(["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
  const dir = result.stdout.slice(0, -1);
  if (result.code !== 0 || !result.stdout.endsWith("\n") || dir.includes("\n") || !isAbsolute(dir))
    deferNow("Git objects path is not readable");
  const alternates = join(dir, "info", "alternates");
  const pack = join(dir, "pack");
  const loose = new Set<string>();
  const snapshot = () => {
    try {
      if (!ordinary() || !missing(alternates)) return undefined;
      for (const path of loose) if (!missing(path)) return undefined;
      return packStamp(pack);
    } catch {
      return undefined;
    }
  };
  const before = snapshot();
  if (before === undefined) conflictDefer("unstable or unsupported Git object store");
  journal.addCheck(() => {
    const after = snapshot();
    return (
      after !== undefined &&
      before.names.length === after.names.length &&
      before.tags.length === after.tags.length &&
      before.names.every((name, i) => name === after.names[i]) &&
      before.tags.every((tag, i) => tag === after.tags[i])
    );
  });
  return (oid) => {
    const path = join(dir, oid.slice(0, 2), oid.slice(2));
    if (loose.has(path)) return false;
    const found = git(["cat-file", "-e", oid]);
    if (found.code === 0) return true;
    if (found.code !== 1) deferNow("Git object lookup failed");
    if (loose.size >= MAX_MISSING_OBJECTS) deferNow("too many missing Git objects");
    try {
      if (missing(path)) {
        loose.add(path);
        return false;
      }
    } catch {
      deferNow("Git loose object is not readable");
    }
    return conflictDefer("Git loose object appeared during lookup");
  };
}
