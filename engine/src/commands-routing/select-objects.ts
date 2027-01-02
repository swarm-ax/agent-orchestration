import { Buffer } from "node:buffer";
import { lstatSync, readdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { RACY_NS, type ReadJournal } from "../commands/review/entry-e1.ts";
import type { Git } from "../commands/review/refs.ts";
import { conflictDefer, deferNow } from "./types.ts";

// Bounded per-path loose-object tracking avoids racy-timestamp false defers from unrelated
// commits touching objects/<2-hex>, while still capping lstat work at commit time.
const MAX_MISSING_OBJECTS = 1024;
const MAX_BATCH_OIDS = 4096;

const missing = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) === undefined;

const isLooseAbsent = (path: string): boolean => {
  try {
    return missing(path);
  } catch {
    deferNow("Git loose object is not readable");
  }
};

const isHexOid = (oid: string, length: number): boolean => {
  if (oid.length !== length) return false;
  for (let i = 0; i < length; i++) {
    const code = oid.charCodeAt(i);
    if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102))) return false;
  }
  return true;
};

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
  candidateOids?: () => readonly string[],
): (oid: string) => boolean {
  const ordinary = () =>
    env.GIT_OBJECT_DIRECTORY === undefined && env.GIT_ALTERNATE_OBJECT_DIRECTORIES === undefined;
  if (!ordinary()) deferNow("alternate Git object environment");
  const result = git(["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
  const dir = result.stdout.slice(0, -1);
  if (result.code !== 0 || !result.stdout.endsWith("\n") || dir.includes("\n") || !isAbsolute(dir))
    deferNow("Git objects path is not readable");
  const format = git(["rev-parse", "--show-object-format"]);
  const oidLength =
    format.code === 0 && format.stdout === "sha1\n"
      ? 40
      : format.code === 0 && format.stdout === "sha256\n"
        ? 64
        : deferNow("unsupported Git object format");
  const alternates = join(dir, "info", "alternates");
  const pack = join(dir, "pack");
  const loose = new Set<string>();
  const batchPresentLoose = new Set<string>();
  const batchNeedsCheck = new Set<string>();
  const batchMissing = new Set<string>();
  let batched = false;
  let batchBroken = false;
  const loosePath = (oid: string) => join(dir, oid.slice(0, 2), oid.slice(2));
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
  const sealMissing = (oid: string): void => {
    const path = loosePath(oid);
    if (loose.size >= MAX_MISSING_OBJECTS) deferNow("too many missing Git objects");
    if (!isLooseAbsent(path)) conflictDefer("Git loose object appeared during lookup");
    loose.add(path);
  };
  const verifyPresent = (oid: string): boolean => {
    const check = git(["cat-file", "-e", oid]);
    if (check.code === 0) return true;
    if (check.code !== 1) deferNow("Git object lookup failed");
    return conflictDefer("Git loose object disappeared during lookup");
  };
  const singleLookup = (oid: string): boolean => {
    const found = git(["cat-file", "-e", oid]);
    if (found.stderr !== "" || (found.code !== 0 && found.code !== 1))
      deferNow("Git object lookup failed");
    if (found.code === 0) return true;
    sealMissing(oid);
    return false;
  };
  const parseBatch = (
    unique: readonly string[],
    found: { code: number; stdout: string; stderr: string },
  ): { present: string[]; missing: string[]; requestedPresent: boolean } | undefined => {
    if (found.code !== 0 || found.stderr !== "" || !found.stdout.endsWith("\n")) return undefined;
    const lines = found.stdout.slice(0, -1).split("\n");
    if (lines.length !== unique.length) return undefined;
    const present: string[] = [];
    const missingOids: string[] = [];
    let requestedPresent = false;
    for (let i = 0; i < unique.length; i++) {
      const oid = unique[i];
      const line = lines[i];
      if (oid === undefined || line === undefined) return undefined;
      if (line === `${oid} missing`) {
        if (i !== 0 && batchMissing.size + missingOids.length < MAX_BATCH_OIDS)
          missingOids.push(oid);
        continue;
      }
      if (line !== oid) return undefined;
      present.push(oid);
      if (i === 0) requestedPresent = true;
    }
    return { present, missing: missingOids, requestedPresent };
  };
  const isKnown = (oid: string): boolean =>
    batchPresentLoose.has(oid) ||
    batchNeedsCheck.has(oid) ||
    batchMissing.has(oid) ||
    loose.has(loosePath(oid));
  const collectBatch = (requested: string, extras: readonly string[]): string[] => {
    const seen = new Set<string>([requested]);
    const unique: string[] = [requested];
    for (const extra of extras) {
      if (unique.length >= MAX_BATCH_OIDS) break;
      if (!isHexOid(extra, oidLength) || seen.has(extra) || isKnown(extra)) continue;
      seen.add(extra);
      unique.push(extra);
    }
    return unique;
  };
  const lookup = (requested: string, extras: readonly string[]): boolean => {
    const unique = collectBatch(requested, extras);
    const input = Buffer.from(unique.join("\n") + "\n");
    const found = git(["cat-file", "--batch-check=%(objectname)"], input);
    const parsed = parseBatch(unique, found);
    if (parsed === undefined) {
      // Never let a speculative candidate poison the requested OID or retry a broken batch per row.
      if (unique.length > 1) {
        batchBroken = true;
        return singleLookup(requested);
      }
      deferNow("Git object lookup failed");
    }
    for (const oid of parsed.missing) batchMissing.add(oid);
    for (const oid of parsed.present) {
      // Never infer packed presence from an absent loose file: a concurrent git prune
      // between batch-check and lstat looks identical to a packed object. Verify via cat-file -e.
      if (!isLooseAbsent(loosePath(oid))) batchPresentLoose.add(oid);
      else if (oid !== requested && batchNeedsCheck.size < MAX_BATCH_OIDS) batchNeedsCheck.add(oid);
    }
    if (parsed.requestedPresent)
      return batchPresentLoose.has(requested) ? true : verifyPresent(requested);
    sealMissing(requested);
    return false;
  };
  return (oid) => {
    if (!isHexOid(oid, oidLength)) deferNow("unsupported Git object format");
    if (loose.has(loosePath(oid))) return false;
    if (batchBroken) return singleLookup(oid);
    if (batchNeedsCheck.has(oid)) return verifyPresent(oid);
    if (batchPresentLoose.has(oid)) {
      if (!isLooseAbsent(loosePath(oid))) return true;
      return verifyPresent(oid);
    }
    if (batchMissing.has(oid)) {
      batchMissing.delete(oid);
      sealMissing(oid);
      return false;
    }
    const extras = batched ? [] : (candidateOids?.() ?? []);
    batched = true;
    return lookup(oid, extras);
  };
}
