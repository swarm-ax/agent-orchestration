import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  type Stats,
} from "node:fs";

import { checkPlainGateIndex } from "../commands/ledger/gate-state.ts";
import { suffixesOf, withLedgerSnapshot } from "../commands/ledger/reader.ts";
import { reviewEntries } from "../commands/review/ledger-read.ts";
import { deferralReason } from "../commands/shared/result.ts";
import { writeTarget } from "../slice-router/wrote.ts";
import { deferNow } from "./types.ts";

const events = ["select", "select-receipt", "dispatch-check"];
const RECHECK_BYTES = 256 * 1024; // `_RECHECK_BYTES` in orch_store.py

const stat = (path: string): Stats | undefined => lstatSync(path, { throwIfNoEntry: false });

const judge = (): never => deferNow("receipt inputs changed");

/** The bytes from one before `offset`, which show whether the old text ended its line. */
function tail(path: string, now: Stats, from: number): Buffer {
  const bytes = Buffer.alloc(now.size - from);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (fstatSync(fd).ino !== now.ino || readSync(fd, bytes, 0, bytes.length, from) < bytes.length)
      judge();
  } finally {
    closeSync(fd);
  }
  return bytes;
}

const sameFile = (before: Stats | undefined, now: Stats): boolean =>
  before === undefined || (before.ino === now.ino && before.dev === now.dev);

/** What another writer appended since `before`; anything but a small append is Python's to judge. */
function appended(path: string, before: Stats | undefined): string[] {
  const now = stat(path);
  if (now === undefined) return before === undefined ? [] : judge();
  if (!now.isFile() || !sameFile(before, now)) judge();
  const offset = before?.size ?? 0;
  const size = now.size - offset;
  if (size < 0 || size > RECHECK_BYTES) judge();
  if (size === 0) return before?.mtimeMs === now.mtimeMs ? [] : judge();
  const from = Math.max(0, offset - 1);
  const bytes = tail(path, now, from);
  if (offset > 0 && bytes[0] !== 0x0a) judge();
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const text = utf8.decode(bytes.subarray(offset - from));
  if (!text.endsWith("\n") || text.includes("\r")) judge();
  return text.split("\n").slice(0, -1);
}

const segments = (path: string): string =>
  suffixesOf(path)
    .filter((name) => name.startsWith(".archive-") || name.startsWith(".rollup"))
    .sort()
    .join("\n");

type LayoutBefore = { active: Stats | undefined; segments: string };
const layoutBefore = (path: string): LayoutBefore => ({
  active: stat(path),
  segments: segments(path),
});

/**
 * A usage stream that appeared without a layout byte while this call waited. Python, already past
 * its layout check, still appends to the decision ledger, but a new Python run refuses that layout,
 * so this one case is answered here instead of handed off.
 */
const usageOrphaned = (path: string): boolean =>
  stat(path + ".usage.jsonl") !== undefined && (stat(path + ".order")?.size ?? 0) === 0;

/** `unused` over the rows appended since `before`, which is all the caller has not read yet. */
function recheckAppended(path: string, before: LayoutBefore, unused: () => boolean): boolean {
  if (segments(path) !== before.segments) judge();
  const lines = appended(path, before.active).map((text, at) => ({
    pos: at,
    segment: path,
    number: at + 1,
    text,
  }));
  return withLedgerSnapshot(path, lines, unused);
}

function fresh(path: string, run: string): boolean {
  let used = false;
  for (const [, row] of reviewEntries(path, { strict: true, events, lastKeyWins: true }))
    if (row.get("run_id") === run) used = true;
  return !used;
}

/** The checks repeated under the writer lock, taken from the state before the wait. */
export function lockedRecheck(
  path: string,
  gates: string,
  run: string,
): { fresh: () => boolean; orphaned: () => boolean; surface: (error: unknown) => void } {
  const before = layoutBefore(path);
  const state = { locked: false, orphaned: false };
  const unused = () => fresh(path, run);
  return {
    fresh: () => {
      state.locked = true;
      checkPlainGateIndex(gates);
      state.orphaned = usageOrphaned(path);
      return state.orphaned ? recheckAppended(path, before, unused) : unused();
    },
    orphaned: () => state.orphaned,
    // Another writer changed the layout during the wait. With nothing written, the lock is released
    // and Python runs the whole call on the ledger as it is now.
    surface: (error) => {
      if (!state.locked || writeTarget() !== undefined) return;
      if (deferralReason(error) !== undefined) throw error;
      deferNow("receipt inputs changed");
    },
  };
}
