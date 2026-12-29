// One snapshot shared by the pause and owner checks. Explicit plan reads stay strict.
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { planFile } from "../commands/board/sandbox.ts";
import { pyJsonLoads, type PyObject } from "../commands/landing/forge/py-json.ts";
import { gateLabel, gateRepoLabel, validEntry } from "../commands/ledger/gate-rows.ts";
import {
  probeDir,
  probeFile,
  fastFileMatch,
  type FileEntry,
  type ReadJournal,
} from "../commands/review/entry-e1.ts";
import { deferNow } from "./result.ts";

export type { ReadJournal };
type PlanText = { name: string; path: string; real: string; text: string };
type Check = (plan: PlanText, previous: boolean) => void;
type Watch = { folder: string; plans: PlanText[]; checks: Check[] };
const watches = new WeakMap<ReadJournal, Watch>();
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const tracked = (name: string) => planFile(name) || name.endsWith(".threads.json");

function decode(folder: string, name: string, file: FileEntry): PlanText {
  try {
    return { name, path: join(folder, name), real: file.real, text: utf8.decode(file.bytes) };
  } catch {
    return deferNow("plan is not readable UTF-8");
  }
}

export function watchPlansDir(journal: ReadJournal, folder: string, dispatch = false): Watch {
  const prior = watches.get(journal);
  if (prior !== undefined) {
    if (prior.folder !== folder) deferNow("plans folder changed");
    return prior;
  }
  const dir = probeDir(folder);
  if (dir.kind === "dangling") deferNow("unreadable plans folder");
  const files = new Map<string, ReturnType<typeof probeFile>>();
  const watch: Watch = { folder, plans: [], checks: [] };
  for (const name of dir.kind === "dir" ? dir.entries.filter(tracked) : []) {
    const snap = probeFile(join(folder, name));
    files.set(name, snap);
    if (dispatch && snap.kind === "dangling") continue;
    if (snap.kind !== "file") deferNow("plan changed");
    if (planFile(name)) watch.plans.push(decode(folder, name, snap));
  }
  const verifyFile = (name: string, strict: boolean) => {
    const path = join(folder, name);
    const old = files.get(name);
    if (old?.kind === "file" && fastFileMatch(path, old)) return true;
    const next = probeFile(path);
    if (next.sig === old?.sig) return true;
    if (
      strict ||
      !watch.checks.length ||
      !planFile(name) ||
      (old && (old.kind !== "file" || old.meta[1] !== undefined)) ||
      next.kind === "dangling" ||
      (next.kind === "file" && next.meta[1] !== undefined)
    )
      return false;
    for (const snap of [old, next]) {
      if (snap?.kind !== "file") continue;
      const plan = decode(folder, name, snap);
      for (const check of watch.checks) check(plan, snap === old);
    }
    return true;
  };
  const [, link] = dir.sig.split("\0", 2);
  const trackedNames = [...files.keys()];
  const verify = (strict: boolean) => {
    const current = probeDir(folder);
    if (current.kind === "dangling") return false;
    if (current.kind === "dir" && current.sig.split("\0", 2)[1] !== (link ?? "")) return false;
    if (dir.kind === "dir" && (current.kind !== "dir" || current.real !== dir.real)) return false;
    const names = new Set(trackedNames);
    if (current.kind === "dir")
      for (const name of current.entries) if (tracked(name)) names.add(name);
    return [...names].every((name) => verifyFile(name, strict));
  };
  journal.addDirCheck(folder, () => verify(true));
  journal.addCheck(() => verify(false));
  watches.set(journal, watch);
  return watch;
}

export type GateWatchScope = {
  readonly gate: "select" | "dispatch-check";
  readonly repo: string;
  readonly ref: string;
};

function gateEntries(file: ReturnType<typeof probeFile>, select: boolean): PyObject | undefined {
  if (file.kind === "absent") return undefined;
  if (file.kind !== "file" || file.meta[1] !== undefined) deferNow("dangling gate index");
  try {
    const loaded = pyJsonLoads(utf8.decode(file.bytes));
    if (loaded instanceof Map) return loaded as PyObject;
  } catch (error) {
    if (select) throw error;
  }
  if (select) deferNow("the gate index needs Python");
  return deferNow("gate index is not a readable UTF-8 JSON object");
}

export function watchGatesSemantic(
  journal: ReadJournal,
  index: string,
  scope: GateWatchScope,
): PyObject | undefined {
  const key = `${scope.gate}:${gateRepoLabel(scope.repo)}/${gateLabel(scope.ref)}`;
  const file = probeFile(index);
  const select = scope.gate === "select";
  const initial = gateEntries(file, select);
  journal.addCheck(() => {
    if (file.kind === "file" && fastFileMatch(index, file)) return true;
    const next = gateEntries(probeFile(index), select);
    if (
      select &&
      next &&
      (!initial || !next.size || ![...next].every(([name, value]) => validEntry(name, value)))
    )
      return false;
    return isDeepStrictEqual(initial?.get(key), next?.get(key));
  });
  return initial;
}
