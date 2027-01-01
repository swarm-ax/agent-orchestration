// Single pre-lock governance ledger view via shared ReadJournal, watchPlainGit, and scanLedger.
import { Buffer, isUtf8 } from "node:buffer";
import { dirname, join, resolve } from "node:path";

import { PyFloat, type PyJson, type PyObject } from "../commands/landing/forge/py-json.ts";
import { hasBareCarriageReturn, lineEnd } from "../commands/ledger/reader.ts";
import {
  createReadJournal,
  GOVERNANCE_DROPPED_EVENTS,
  loadGovernanceArchives,
  persistGovernanceSummaries,
  watchPlainGit,
  withArchiveMemo,
  type GovernanceArchiveBatch,
  type ReadJournal,
  type TailInvalidates,
} from "../commands/review/entry-e1.ts";

export { createReadJournal, withArchiveMemo, type ReadJournal, type TailInvalidates };
import { parseJson } from "../commands/selection/io.ts";
import { RETAINED, retention, type Row } from "../host/ledger.ts";
import { watchGatesSemantic, type GateWatchScope, watchPlansDir } from "./host-watch.ts";
import { pyStrip } from "./pycompat.ts";
import { deferNow } from "./result.ts";

export type LedgerEntry = { pos: number; row: Row; text: string | undefined };
/** `malformed`: 0 = clean, 1 = skipped non-object JSON, 2 = engine-unparseable (defer before refusal). */
export type DispatchLedgerView = {
  real: string;
  entries: readonly LedgerEntry[];
  lineCount: number;
  archived?: boolean;
  incompleteRunHistory?: boolean;
  malformed: 0 | 1 | 2;
  pending: GovernanceArchiveBatch["pending"];
};

type Env = Readonly<Record<string, string | undefined>>;
const DROPPED: ReadonlySet<unknown> = new Set<unknown>(GOVERNANCE_DROPPED_EVENTS);
const isObj = (v: unknown): v is Row => typeof v === "object" && v !== null && !Array.isArray(v);
const isIdx = (k: string): boolean => k === String(Number(k) >>> 0) && k !== "4294967295";
const isSafe = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n) && !Object.is(n, -0);

function parseActiveLine(
  text: string,
  pos: number,
  entries: LedgerEntry[],
  hold: (chars: number) => void,
  malformed: 0 | 1 | 2,
): 0 | 1 | 2 {
  if (pyStrip(text) === "") return malformed;
  let parsed: unknown;
  try {
    parsed = parseJson(text);
  } catch {
    return 2;
  }
  if (!isObj(parsed)) return malformed === 2 ? 2 : 1;
  if (
    !DROPPED.has(parsed.event) ||
    (parsed.event === "gate" && ("run_id" in parsed || "worker_run" in parsed))
  ) {
    hold(text.length);
    entries.push({ pos, row: parsed, text });
  }
  return malformed;
}

function consumeBlock(
  block: Buffer,
  entries: LedgerEntry[],
  hold: (chars: number) => void,
  state: { pos: number; malformed: 0 | 1 | 2 },
): void {
  if (hasBareCarriageReturn(block)) deferNow("ledger has carriage returns");
  if (!isUtf8(block)) deferNow("the ledger is not UTF-8");
  for (let from = 0; from < block.length;) {
    const nl = block.indexOf(0x0a, from);
    const to = nl < 0 ? block.length : nl;
    const end = lineEnd(block, from, to);
    const text = block.toString("utf8", from, end);
    state.malformed = parseActiveLine(text, state.pos++, entries, hold, state.malformed);
    from = to + 1;
  }
}

/** Loads governance archives + active file via `journal.scanLedger`, with no locks or cache writes. */
export function loadDispatchLedger(
  journal: ReadJournal,
  ledger: string,
  env?: Env,
): DispatchLedgerView {
  return journal.scanLedger(ledger, (scan) => {
    const cEnv =
      env === undefined || env.PYTHONINTMAXSTRDIGITS !== undefined ? { AO_LEDGER_CACHE: "0" } : env;
    const batch = loadGovernanceArchives(scan.archives, cEnv, { maxRetainedChars: RETAINED });
    if (batch.retainedExceeded) deferNow("ledger keeps too much in memory");
    const hold = retention();
    hold(batch.retainedChars);
    const entries: LedgerEntry[] = [];
    for (const [pos, row] of batch.entries) entries.push({ pos, row, text: undefined });
    const state: { pos: number; malformed: 0 | 1 | 2 } = {
      pos: batch.lineCount,
      malformed: batch.firstMalformed !== null ? 2 : 0,
    };
    let carry: Buffer = Buffer.alloc(0);
    for (const chunk of scan.readActiveChunks()) {
      const buf = carry.length === 0 ? chunk : Buffer.concat([carry, chunk]);
      const cut = buf.lastIndexOf(0x0a) + 1;
      if (cut > 0) consumeBlock(buf.subarray(0, cut), entries, hold, state);
      carry = cut > 0 ? Buffer.from(buf.subarray(cut)) : buf;
    }
    if (carry.length > 0) consumeBlock(carry, entries, hold, state);
    return {
      real: scan.real,
      archived: scan.archives.length > 0,
      entries,
      lineCount: state.pos,
      incompleteRunHistory: batch.entries.length !== batch.lineCount,
      malformed: state.malformed,
      pending: batch.pending,
    };
  });
}

export function saveGovernanceCache(pending: GovernanceArchiveBatch["pending"], env?: Env): void {
  try {
    if (env !== undefined && pending.length > 0) persistGovernanceSummaries(pending, env);
  } catch {
    /* best-effort */
  }
}

function toPyJson(v: unknown): PyJson {
  if (v === null || typeof v === "boolean" || typeof v === "string") return v;
  if (typeof v === "number")
    return isSafe(v) && Number.isSafeInteger(v) ? v : deferNow("cached number");
  if (Array.isArray(v)) return v.map(toPyJson);
  if (!isObj(v)) return deferNow("cached value");
  const keys = Object.keys(v);
  if (keys.length === 1 && keys[0] === "\0float")
    return isSafe(v["\0float"]) ? new PyFloat(v["\0float"]) : deferNow("cached float");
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

/** Use the same assets snapshot for policy and storage checks. Missing assets use defaults. */
export function dispatchAssetsBytes(journal: ReadJournal, path: string): Buffer | undefined {
  const entry = journal.readFile(path);
  return entry.kind === "file" ? entry.bytes : undefined;
}

export function watchDispatchInputs(
  journal: ReadJournal,
  paths: { assetsPath: string; cwd: string; repoRoot: string; plansDir: string; observed?: string },
): void {
  const root = resolve(paths.cwd, paths.repoRoot);
  journal.readFile(paths.assetsPath);
  journal.readFile(join(dirname(paths.assetsPath), "catalog.local.yaml"));
  journal.readFile(join(root, "AGENTS.md"));
  journal.readFile(join(root, ".agents", "orchestration.md"));
  if (
    paths.observed !== undefined &&
    paths.observed !== "" &&
    paths.observed !== "-" &&
    !paths.observed.startsWith("~") &&
    !paths.observed.includes("\0")
  ) {
    const entry = journal.readFile(resolve(paths.cwd, paths.observed));
    if (entry.kind === "dangling" || (entry.kind === "file" && entry.symlink))
      deferNow("symlinked observation file needs Python");
  }
  watchPlansDir(journal, paths.plansDir, true);
}

export function watchGatesIndex(
  journal: ReadJournal,
  realLedger: string,
  scope: GateWatchScope,
): void {
  watchGatesSemantic(journal, `${realLedger}.gates.json`, scope);
}

export function watchDispatchGit(
  journal: ReadJournal,
  cwd: string,
  repoRoot: string,
  env: Env,
  requireFullHistory = false,
): void {
  watchPlainGit(journal, resolve(cwd, repoRoot), env, {
    mode: "refs",
    scoped: true,
    requireFullHistory,
  });
}
export { transfersSet, withoutPython } from "../commands/shared/standalone.ts";
