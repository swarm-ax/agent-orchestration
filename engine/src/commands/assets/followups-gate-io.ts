// Gate index JSON I/O, locking, and row updates for `followups --done/--rekey` (#618 A5).

import { readRegularFile, statSync } from "../../regular-file.ts";
import { JsonDecodeError } from "../landing/forge/errors.ts";
import { pyDumpsCompact } from "../landing/forge/executable.ts";
import { nodeLocks } from "../landing/forge/node-locks.ts";
import {
  isDict,
  isList,
  pyJsonLoads,
  type PyJson,
  type PyObject,
} from "../landing/forge/py-json.ts";
import { sameItem, sortedText } from "../landing/forge/py-value.ts";
import { boundedLock, gatesLockPath } from "../landing/forge/state-files.ts";
import { appendGate, gateFollowup, validEntry } from "../ledger/gate-rows.ts";
import { writeArchive } from "./followups-archive.ts";
import { nodeAssetsFileOps } from "./transaction.ts";

export { gateFollowup };
export type { PyJson, PyObject };

const pauseBuf = new Int32Array(new SharedArrayBuffer(4));
const sleepSec = (s: number): void => void Atomics.wait(pauseBuf, 0, 0, Math.max(0, s * 1000));
export const isEnoent = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === "ENOENT";

function statPlainIndex(index: string, onError: (msg: string) => never): boolean {
  let info;
  try {
    info = statSync(index);
  } catch (err) {
    if (isEnoent(err)) return false;
    return onError("gate index unreadable");
  }
  if (!info.isFile() && !info.isDirectory()) return onError("gate index is not a plain file");
  return true;
}

function loadGateJson(index: string, onError: (msg: string) => never): PyJson {
  if (!statPlainIndex(index, onError)) return new Map();
  const bytes = readRegularFile(index);
  try {
    return pyJsonLoads(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch (err) {
    if (err instanceof JsonDecodeError || err instanceof TypeError) return null;
    return onError(err instanceof Error ? err.message : "gate index needs Python");
  }
}

export function precheckGateFile(index: string, onError: (msg: string) => never): boolean {
  let info;
  try {
    info = statSync(index);
  } catch (err) {
    if (isEnoent(err)) return false;
    return onError("gate index unreadable");
  }
  if (info.isDirectory()) return true;
  if (!info.isFile()) return onError("gate index is not a plain file");
  try {
    loadGateJson(index, onError);
  } catch (err) {
    if (typeof (err as NodeJS.ErrnoException).errno !== "number") throw err;
  }
  return true;
}

function applyCleared(
  state: Map<string, PyJson>,
  cleared: readonly string[],
  reason: string,
  nowIso: string,
  append: (row: Record<string, string>) => void,
): void {
  for (const [key, value] of Array.from(state)) {
    const prev = value as PyObject;
    const rawHeld = prev.get("followups");
    if (!isList(rawHeld)) continue;
    const held: string[] = [];
    for (const d of rawHeld) if (typeof d === "string") held.push(d);
    const left = [...cleared];
    const remaining = held.filter((d) => {
      const at = left.indexOf(d);
      return at < 0 || left.splice(at, 1).length === 0;
    });
    if (remaining.length === held.length) continue;
    if (remaining.length > 0) {
      const next = new Map<string, PyJson>(prev);
      const nextList: PyJson[] = [];
      for (const item of sortedText(remaining)) nextList.push(item);
      next.set("followups", nextList);
      state.set(key, next);
    } else {
      appendGate(append, {
        gate: prev.get("gate") as string,
        ref: prev.get("ref") as string,
        reason,
        ts: nowIso,
      });
      state.delete(key);
    }
  }
}

export function updateGateIndexFile(
  index: string,
  cleared: readonly string[],
  reason: string,
  nowIso: string,
  append: (row: Record<string, string>) => void,
  onError: (msg: string) => never,
  lines: string[],
): void {
  if (!statSync(index, { throwIfNoEntry: false })) return;
  const locks = nodeLocks({ sleep: sleepSec });
  const clock = { monotonic: () => performance.now() / 1000, sleep: sleepSec };
  const ops = nodeAssetsFileOps();
  boundedLock(locks, clock, gatesLockPath(index), clock.monotonic() + 30, () => {
    const loaded = loadGateJson(index, onError);
    const state = new Map<string, PyJson>();
    if (isDict(loaded))
      for (const [k, v] of Array.from(loaded)) if (validEntry(k, v)) state.set(k, v);
    if (!isDict(loaded) || state.size !== loaded.size)
      lines.push("note: invalid gate index entries ignored");
    applyCleared(state, cleared, reason, nowIso, append);
    if (state.size === 0) {
      try {
        ops.unlink(index);
      } catch (err) {
        if (!isEnoent(err)) throw err;
      }
    } else if (!sameItem(state, loaded))
      writeArchive(index, `${pyDumpsCompact(state)}\n`, ops, false);
    return true;
  });
}
