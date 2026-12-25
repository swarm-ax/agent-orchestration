// Single pre-lock governance ledger view and exact PyObject conversion for E3 dispatch-check.
import { closeSync, fstatSync } from "node:fs";

import { PyFloat, type PyJson, type PyObject } from "../commands/landing/forge/py-json.ts";
import {
  archivesOf,
  linesOf,
  located,
  named,
  openSegment,
  type ReadFailure,
} from "../commands/ledger/reader.ts";
import {
  GOVERNANCE_DROPPED_EVENTS,
  loadGovernanceArchives,
  persistGovernanceSummaries,
  segmentStamp,
  type GovernanceArchiveBatch,
  type LedgerRevision,
  type LedgerSegmentRev,
  type SegmentStamp,
} from "../commands/review/entry-e1.ts";
import { parseJson } from "../commands/selection/io.ts";
import { RETAINED, retention, type Row } from "../host/ledger.ts";
import { pyStrip } from "./pycompat.ts";
import { deferNow } from "./result.ts";

export {
  captureSideStamps,
  checkDispatchTail,
  type SideStamps,
  type TailInvalidates,
} from "./verdict-tail.ts";
export type { LedgerRevision };

const DROPPED: ReadonlySet<unknown> = new Set<unknown>(GOVERNANCE_DROPPED_EVENTS);
const fail = (_k: ReadFailure, r: string): never => deferNow(r);
const isObj = (v: unknown): v is Row => typeof v === "object" && v !== null && !Array.isArray(v);
const isIdx = (k: string) => k === String(Number(k) >>> 0) && k !== "4294967295";

/** Loads governance archives + live file with `seen = { pos: batch.lineCount }`, no locks or cache writes. */
export function loadDispatchLedger(
  ledger: string,
  env?: Readonly<Record<string, string | undefined>>,
  opts: {
    readonly insideLock?: boolean;
    readonly onLedgerRead?: ((insideLock: boolean) => void) | undefined;
  } = {},
): DispatchLedgerView {
  opts.onLedgerRead?.(opts.insideLock === true);
  const real = located(ledger, fail);
  if (real === undefined)
    return {
      real,
      rev: [[ledger, null]],
      entries: [],
      lineCount: 0,
      malformed: false,
      pending: [],
    };
  const active = openSegment(real, fail);
  try {
    const listed = archivesOf(real, fail);
    const same = () => {
      const now = named(real, fail);
      return now?.ino === active?.stat.ino && now?.dev === active?.stat.dev;
    };
    if (!same()) deferNow("ledger rotated while reading");
    const rev: LedgerSegmentRev[] = listed.map((a): LedgerSegmentRev => [a, segmentStamp(a)]);
    if (active === undefined) rev.push([real, null]);
    else {
      const s = fstatSync(active.fd, { bigint: true });
      const stamp: SegmentStamp = [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs];
      rev.push([real, stamp]);
    }
    const cEnv =
      env === undefined || env.PYTHONINTMAXSTRDIGITS !== undefined ? { AO_LEDGER_CACHE: "0" } : env;
    const batch = loadGovernanceArchives(listed, cEnv, { maxRetainedChars: RETAINED });
    if (batch.retainedExceeded) deferNow("ledger keeps too much in memory");
    const hold = retention();
    hold(batch.retainedChars);
    const entries: LedgerEntry[] = [];
    for (const [pos, row] of batch.entries) entries.push({ pos, row, text: undefined });
    let malformed = batch.firstMalformed !== null;
    // Physical positions MUST continue from batch.lineCount (never 0 or entries.length).
    const seen = { pos: batch.lineCount };
    if (active !== undefined) {
      for (const { pos, text } of linesOf(active.fd, real, { fail }, seen)) {
        if (pyStrip(text) === "") continue;
        let parsed: unknown;
        if (!text.includes("\\u0000")) {
          try {
            parsed = parseJson(text);
          } catch {
            parsed = undefined;
          }
        }
        if (!isObj(parsed)) malformed = true;
        else if (!DROPPED.has(parsed.event)) {
          hold(text.length);
          entries.push({ pos, row: parsed, text });
        }
      }
    }
    if (!same() || archivesOf(real, fail).join("\n") !== listed.join("\n"))
      deferNow("ledger rotated while reading");
    return { real, rev, entries, lineCount: seen.pos, malformed, pending: batch.pending };
  } finally {
    if (active !== undefined) closeSync(active.fd);
  }
}

export type LedgerEntry = { pos: number; row: Row; text: string | undefined };
export type DispatchLedgerView = {
  real: string | undefined;
  rev: LedgerRevision;
  entries: readonly LedgerEntry[];
  lineCount: number;
  malformed: boolean;
  pending: GovernanceArchiveBatch["pending"];
};

export function saveGovernanceCache(
  pending: GovernanceArchiveBatch["pending"],
  env?: Readonly<Record<string, string | undefined>>,
): void {
  if (env === undefined || pending.length === 0) return;
  try {
    persistGovernanceSummaries(pending, env);
  } catch {
    // Cache write failures never change output or exit code.
  }
}

function toPyJson(v: unknown): PyJson {
  if (v === null || typeof v === "boolean" || typeof v === "string") return v;
  if (typeof v === "number")
    return Number.isSafeInteger(v) && !Object.is(v, -0) ? v : deferNow("cached number");
  if (Array.isArray(v)) return v.map(toPyJson);
  if (!isObj(v)) return deferNow("cached value");
  const keys = Object.keys(v);
  if (keys.length === 1 && keys[0] === "\0float") {
    const n = v["\0float"];
    return typeof n === "number" && Number.isFinite(n) && !Object.is(n, -0)
      ? new PyFloat(n)
      : deferNow("cached float");
  }
  const map = new Map<string, PyJson>();
  for (const k of keys) {
    if (isIdx(k) || k === "__proto__") deferNow("cached key");
    map.set(k, toPyJson(v[k]));
  }
  return map;
}

export const rowToPyObject = (row: unknown): PyObject => {
  const out = toPyJson(row);
  return out instanceof Map ? out : deferNow("ledger row needs Python");
};
