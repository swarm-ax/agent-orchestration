// Scoped semantic watch for `plans/`: O(1) stat fast-path; re-reads only changed/added files.
import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";

import { planFile } from "../commands/board/sandbox.ts";
import {
  DEFAULT_JOURNAL_MAX_FILE_BYTES,
  fastFileMatch,
  probeFile,
  type FileEntry,
  type ReadJournal,
} from "../commands/review/entry-e1.ts";
export type { ReadJournal };
import { deferNow } from "./result.ts";
export { watchGatesSemantic, type GateWatchScope } from "../commands-routing/record-state.ts";

export type PlanChange =
  | { kind: "upsert"; name: string; path: string; real: string; text: string }
  | { kind: "delete"; name: string; path: string; real: string }
  | { kind: "threads"; name: string; slug: string };
type PlanPredicate = (change: PlanChange) => boolean;
type DirSnap =
  | { kind: "absent" }
  | { kind: "dir"; link: string | undefined; real: string; files: Map<string, FileEntry> };
export type PlansWatch = { folder: string; snap: DirSnap; predicates: PlanPredicate[] };

const BIG = { bigint: true } as const;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const watches = new WeakMap<ReadJournal, Map<string, PlansWatch>>();
const isTracked = (name: string): boolean => planFile(name) || name.endsWith(".threads.json");

function statOpt(path: string, follow: boolean) {
  try {
    return follow ? statSync(path, BIG) : lstatSync(path, BIG);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
}

const sameSymlink = (prev: FileEntry | undefined, cur: FileEntry): boolean =>
  prev === undefined
    ? cur.meta[1] === undefined
    : (prev.meta[1] !== undefined) === (cur.meta[1] !== undefined) &&
      (prev.meta[1] === undefined || (cur.meta[1] === prev.meta[1] && cur.real === prev.real));

function captureDir(folder: string): DirSnap {
  const l = statOpt(folder, false);
  if (l === null) return { kind: "absent" };
  if (l === undefined) deferNow("unreadable plans folder");
  const link = l.isSymbolicLink() ? readlinkSync(folder) : undefined;
  const ts = link === undefined ? l : statOpt(folder, true);
  if (ts === null || ts === undefined || !ts.isDirectory()) deferNow("unreadable plans folder");
  const real = realpathSync.native(folder);
  const files = new Map<string, FileEntry>();
  for (const name of readdirSync(folder).sort()) {
    if (!isTracked(name)) continue;
    const snap = probeFile(join(folder, name), DEFAULT_JOURNAL_MAX_FILE_BYTES);
    if (snap.kind !== "file") deferNow("plan changed");
    files.set(name, snap);
  }
  if (realpathSync.native(folder) !== real || (link !== undefined && readlinkSync(folder) !== link))
    deferNow("path identity changed during read");
  return { kind: "dir", link, real, files };
}

function sameDir(folder: string, snap: Extract<DirSnap, { kind: "dir" }>): boolean {
  const l = statOpt(folder, false);
  if (!l) return false;
  const link = l.isSymbolicLink() ? readlinkSync(folder) : undefined;
  const ts = link === undefined ? l : statOpt(folder, true);
  return (
    link === snap.link && ts?.isDirectory() === true && realpathSync.native(folder) === snap.real
  );
}

function verifyEntry(
  folder: string,
  name: string,
  prev: FileEntry | undefined,
  predicates: readonly PlanPredicate[],
): boolean {
  const abs = join(folder, name);
  if (prev !== undefined && fastFileMatch(abs, prev)) return true;
  const cur = probeFile(abs, DEFAULT_JOURNAL_MAX_FILE_BYTES);
  if (cur.kind !== "file" || !sameSymlink(prev, cur)) return false;
  if (prev !== undefined && cur.hash === prev.hash) return true;
  if (predicates.length === 0) return false;
  const change: PlanChange = name.endsWith(".threads.json")
    ? { kind: "threads", name, slug: name.slice(0, -13) }
    : { kind: "upsert", name, path: abs, real: cur.real, text: utf8.decode(cur.bytes) };
  return predicates.every((fn) => fn(change));
}

function verifyWatch(watch: PlansWatch, strict: boolean): boolean {
  const preds = strict ? [] : watch.predicates;
  try {
    const { folder, snap } = watch;
    if (snap.kind === "absent") {
      const l = statOpt(folder, false);
      if (l === null) return true;
      if (preds.length === 0 || !l || l.isSymbolicLink() || !l.isDirectory()) return false;
      return readdirSync(folder)
        .filter(isTracked)
        .sort()
        .every((n) => verifyEntry(folder, n, undefined, preds));
    }
    if (!sameDir(folder, snap)) return false;
    const names = readdirSync(folder).filter(isTracked).sort();
    const current = new Set(names);
    for (const [name, prev] of Array.from(snap.files)) {
      if (current.has(name)) continue;
      if (preds.length === 0) return false;
      const change: PlanChange = name.endsWith(".threads.json")
        ? { kind: "threads", name, slug: name.slice(0, -13) }
        : { kind: "delete", name, path: join(folder, name), real: prev.real };
      if (!preds.every((fn) => fn(change))) return false;
    }
    return names.every((n) => verifyEntry(folder, n, snap.files.get(n), preds));
  } catch {
    return false;
  }
}

export const plansWatchOf = (journal: ReadJournal, folder: string): PlansWatch | undefined =>
  watches.get(journal)?.get(folder);

export function watchPlansDir(journal: ReadJournal, folder: string): PlansWatch {
  let byDir = watches.get(journal);
  const existing = byDir?.get(folder);
  if (existing !== undefined) return existing;
  const watch: PlansWatch = { folder, snap: captureDir(folder), predicates: [] };
  if (byDir === undefined) {
    byDir = new Map<string, PlansWatch>();
    watches.set(journal, byDir);
  }
  byDir.set(folder, watch);
  journal.addDirCheck(folder, () => verifyWatch(watch, true));
  journal.addCheck(() => verifyWatch(watch, false));
  return watch;
}

export function watchPlanTexts(
  watch: PlansWatch,
): { name: string; path: string; real: string; text: string }[] {
  if (watch.snap.kind !== "dir") return [];
  const found: { name: string; path: string; real: string; text: string }[] = [];
  for (const [name, stamp] of Array.from(watch.snap.files)) {
    if (!planFile(name)) continue;
    try {
      found.push({
        name,
        path: join(watch.folder, name),
        real: stamp.real,
        text: utf8.decode(stamp.bytes),
      });
    } catch {
      return deferNow("plan is not readable UTF-8");
    }
  }
  return found;
}
