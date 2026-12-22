// The Git half of orch_review_lineage.collapse_certified_blobs over one hermetic range: which
// changed paths are blobs at the pinned head, present locally, and with what deps fingerprint
// (siblings at the head, the merge base's tree of the same directory). Fails closed: a directory
// with a non-UTF-8 or duplicate name is never observed.
import { Buffer } from "node:buffer";

import {
  computeDepsFingerprint,
  isSafeRelativePath,
  type ObservedBlob,
} from "../state-store/entry.ts";
import type { HermeticRange } from "./hermetic-git.ts";

type Entry = { readonly type: string; readonly oid: string };
/** Directory → its entries by name; an ambiguous (duplicate) name maps to null. */
type Listing = { readonly dirs: Map<string, Map<string, Entry | null>>; readonly bad: Set<string> };

// ignoreBOM keeps a leading U+FEFF: stripped, "\uFEFFa.ts" would read as a.ts (Python keeps it).
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decode(bytes: Uint8Array): string | undefined {
  try {
    return utf8.decode(bytes);
  } catch {
    return undefined;
  }
}

/** Parses `ls-tree -r -t -z`: `<mode> SP <type> SP <oid> TAB <path> NUL` per entry. */
function parse(raw: Uint8Array): Listing {
  const listing: Listing = { dirs: new Map(), bad: new Set() };
  for (let at = 0; at < raw.length;) {
    const end = raw.indexOf(0, at);
    const record = raw.subarray(at, end < 0 ? raw.length : end);
    at = end < 0 ? raw.length : end + 1;
    const tab = record.indexOf(0x09);
    const [, type, oid, extra] = Buffer.from(record.subarray(0, tab)).toString("latin1").split(" ");
    if (tab < 0 || type === undefined || oid === undefined || extra !== undefined)
      throw new Error("malformed git ls-tree output");
    const path = record.subarray(tab + 1);
    const slash = path.lastIndexOf(0x2f);
    const dir = decode(path.subarray(0, Math.max(slash, 0)));
    // No UTF-8 path lies under a directory whose own name is not UTF-8.
    if (dir === undefined) continue;
    const name = decode(path.subarray(slash + 1));
    const entries = listing.dirs.get(dir) ?? new Map<string, Entry | null>();
    listing.dirs.set(dir, entries);
    if (name === undefined || entries.has(name)) listing.bad.add(dir);
    if (name !== undefined) entries.set(name, entries.has(name) ? null : { type, oid });
  }
  return listing;
}

const split = (path: string) => {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? ["", path] : [path.slice(0, slash), path.slice(slash + 1)];
};

/** True when `dir` or a directory above it shares its name with a sibling entry. */
function ambiguous(listing: Listing, dir: string): boolean {
  if (dir === "") return false;
  const [parent = "", name = ""] = split(dir);
  return listing.dirs.get(parent)?.get(name) === null || ambiguous(listing, parent);
}

/** The merge base's tree OID for `dir`, "<absent>" when nothing is there, undefined otherwise. */
function baseTreeOf(base: Listing, root: string, dir: string): string | undefined {
  if (dir === "") return root;
  if (ambiguous(base, dir)) return undefined;
  const [parent = "", name = ""] = split(dir);
  const entry = base.dirs.get(parent)?.get(name);
  if (entry === undefined) return "<absent>";
  return entry?.type === "tree" ? entry.oid : undefined;
}

/** The changed `paths` a certification can match, as `collapseCertifiedBlobs` observes them. */
export function observeBlobs(range: HermeticRange, paths: readonly string[]): ObservedBlob[] {
  const wanted = [...new Set(paths)].filter(isSafeRelativePath);
  if (wanted.length === 0) return [];
  const trees = range.trees();
  const head = parse(trees.headTree);
  const base = parse(trees.baseTree);
  const found: ObservedBlob[] = [];
  for (const path of wanted) {
    const [dir = "", name = ""] = split(path);
    const entries = head.dirs.get(dir);
    const target = entries?.get(name);
    if (entries === undefined || head.bad.has(dir) || ambiguous(head, dir)) continue;
    if (target?.type !== "blob") continue;
    const baseTree = baseTreeOf(base, trees.baseRoot, dir);
    if (baseTree === undefined) continue;
    const siblings = Object.fromEntries(
      [...entries]
        .filter(([other, entry]) => other !== name && ["blob", "tree"].includes(entry?.type ?? ""))
        .map(([other, entry]) => [other, entry?.oid ?? ""]),
    );
    const depsFingerprint = computeDepsFingerprint(path, siblings, baseTree);
    found.push({ path, blobSha: target.oid, depsFingerprint });
  }
  const present = range.blobsPresent([...new Set(found.map((blob) => blob.blobSha))]);
  return found.filter((blob) => present.has(blob.blobSha));
}
