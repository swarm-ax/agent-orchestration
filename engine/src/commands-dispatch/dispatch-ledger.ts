// Single pre-lock governance ledger view, PyObject conversion, and side-file/tail guards for E3.
import { closeSync, fstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { PyFloat, type PyJson, type PyObject } from "../commands/landing/forge/py-json.ts";
import {
  archivesOf,
  linesOf,
  located,
  named,
  openSegment,
  suffixesOf,
  type ReadFailure,
} from "../commands/ledger/reader.ts";
import {
  captureLedgerRevision,
  GOVERNANCE_DROPPED_EVENTS,
  loadGovernanceArchives,
  persistGovernanceSummaries,
  segmentStamp,
  unaffectedTail,
  type GovernanceArchiveBatch,
  type LedgerRevision,
  type LedgerSegmentRev,
  type TailInvalidates,
} from "../commands/review/entry-e1.ts";
import { parseJson } from "../commands/selection/io.ts";
import { RETAINED, retention, type Row } from "../host/ledger.ts";
import { pyStrip } from "./pycompat.ts";
import { deferNow } from "./result.ts";

export type { LedgerRevision, TailInvalidates };
export type SideStamps = { readonly stamp: string; readonly defer?: "all" | "refs" };
export type LedgerEntry = { pos: number; row: Row; text: string | undefined };
/** `malformed`: 0 = clean, 1 = skipped syntax/non-object, 2 = engine-unparseable (defer before refusal). */
export type DispatchLedgerView = {
  real: string | undefined;
  rev: LedgerRevision;
  entries: readonly LedgerEntry[];
  lineCount: number;
  malformed: 0 | 1 | 2;
  pending: GovernanceArchiveBatch["pending"];
};

const MAX_LOOSE_REFS = 128;
const DROPPED: ReadonlySet<unknown> = new Set<unknown>(GOVERNANCE_DROPPED_EVENTS);
const fail = (_k: ReadFailure, r: string): never => deferNow(r);
const isObj = (v: unknown): v is Row => typeof v === "object" && v !== null && !Array.isArray(v);
const isIdx = (k: string) => k === String(Number(k) >>> 0) && k !== "4294967295";
const isSafe = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n) && !Object.is(n, -0);
const hasInclude = (s: string) => s.toLowerCase().includes("[include");
const BAD_SIDE = (s: string) => s === ".order" || s === ".usage.jsonl" || s.startsWith(".rollup");

/** Loads governance archives + live file with `seen = { pos: batch.lineCount }`, no locks or cache writes. */
export function loadDispatchLedger(
  ledger: string,
  env?: Readonly<Record<string, string | undefined>>,
): DispatchLedgerView {
  const real = located(ledger, fail);
  if (real === undefined)
    return { real, rev: [[ledger, null]], entries: [], lineCount: 0, malformed: 0, pending: [] };
  const active = openSegment(real, fail);
  try {
    const listed = archivesOf(real, fail);
    const same = () => {
      const n = named(real, fail);
      return n?.ino === active?.stat.ino && n?.dev === active?.stat.dev;
    };
    if (!same()) deferNow("ledger rotated while reading");
    const rev: LedgerSegmentRev[] = listed.map((a): LedgerSegmentRev => [a, segmentStamp(a)]);
    const s = active === undefined ? null : fstatSync(active.fd, { bigint: true });
    rev.push([real, s === null ? null : [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs]]);
    const cEnv =
      env === undefined || env.PYTHONINTMAXSTRDIGITS !== undefined ? { AO_LEDGER_CACHE: "0" } : env;
    const batch = loadGovernanceArchives(listed, cEnv, { maxRetainedChars: RETAINED });
    if (batch.retainedExceeded) deferNow("ledger keeps too much in memory");
    const hold = retention();
    hold(batch.retainedChars);
    const entries: LedgerEntry[] = [];
    for (const [pos, row] of batch.entries) entries.push({ pos, row, text: undefined });
    let malformed: 0 | 1 | 2 = batch.firstMalformed !== null ? 2 : 0;
    // Physical positions MUST continue from batch.lineCount (never 0 or entries.length).
    const seen = { pos: batch.lineCount };
    if (active !== undefined) {
      for (const { pos, text } of linesOf(active.fd, real, { fail }, seen)) {
        if (pyStrip(text) === "") continue;
        let parsed: unknown;
        try {
          parsed = parseJson(text);
        } catch {
          malformed = 2;
          continue;
        }
        if (!isObj(parsed)) malformed = malformed === 2 ? 2 : 1;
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

export function saveGovernanceCache(
  pending: GovernanceArchiveBatch["pending"],
  env?: Readonly<Record<string, string | undefined>>,
): void {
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

function fp(path: string): string {
  const s = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (s === undefined) return "absent";
  const tag = `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  if (!s.isFile() || s.size > 65_536n) return `s:${tag}`;
  try {
    return `d:${readFileSync(path, "latin1")}`;
  } catch {
    return `e:${tag}`;
  }
}

function walkRefs(dir: string, out: string[], left: { n: number }): boolean {
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (!walkRefs(p, out, left)) return false;
      } else if (--left.n < 0) return false;
      else out.push(`${p}=${fp(p)}`);
    }
  } catch {
    return true;
  }
  return true;
}

function listDir(dir: string, keep: (n: string) => boolean): string {
  try {
    const names = readdirSync(dir).sort().filter(keep);
    return names.map((n) => `${n}=${fp(join(dir, n))}`).join("\0");
  } catch {
    return "absent";
  }
}

function gitFp(root: string): SideStamps {
  let [dir, raw] = [root, fp(join(root, ".git"))];
  while (raw === "absent" && dirname(dir) !== dir) raw = fp(join((dir = dirname(dir)), ".git"));
  const gitDir = raw.startsWith("d:gitdir:")
    ? resolve(dir, raw.slice(9).trim())
    : raw.startsWith("s:")
      ? join(dir, ".git")
      : undefined;
  if (gitDir === undefined) return { stamp: "nogit" };
  const cRaw = fp(join(gitDir, "commondir"));
  const common = cRaw.startsWith("d:") ? resolve(gitDir, cRaw.slice(2).trim()) : gitDir;
  const f = (b: string, p: string) => fp(join(b, p));
  const [cfg, wt] = [f(common, "config"), f(gitDir, "config.worktree")];
  const parts = ["packed-refs", "reftable/tables.list", "objects/info/alternates"].map((p) =>
    f(common, p),
  );
  parts.push(
    f(gitDir, "HEAD"),
    cfg,
    wt,
    listDir(join(common, "objects/pack"), () => true),
  );
  const [refs, left] = [[] as string[], { n: MAX_LOOSE_REFS }];
  let ok = walkRefs(join(common, "refs"), refs, left);
  if (ok && gitDir !== common) ok = walkRefs(join(gitDir, "refs"), refs, left);
  if (ok) parts.push(refs.sort().join("|"));
  const defer = hasInclude(cfg) || hasInclude(wt) ? "all" : ok ? undefined : "refs";
  return defer === undefined ? { stamp: parts.join("|") } : { stamp: parts.join("|"), defer };
}

export function captureSideStamps(
  assetsPath: string,
  repoRoot: string,
  ledger: string,
  plansDir: string,
): SideStamps {
  const git = gitFp(repoRoot);
  let real = ledger;
  try {
    real = realpathSync.native(ledger);
  } catch {
    /* absent */
  }
  const vals = [
    assetsPath,
    resolve(dirname(resolve(assetsPath)), "catalog.local.yaml"),
    join(repoRoot, "AGENTS.md"),
    join(repoRoot, ".agents/orchestration.md"),
    `${real}.gates.json`,
  ].map(fp);
  vals.push(
    git.stamp,
    listDir(plansDir, (n) => n.endsWith(".md") || n.endsWith(".threads.json")),
  );
  const stamp = vals.join("\x1e");
  return git.defer === undefined ? { stamp } : { stamp, defer: git.defer };
}

export function checkDispatchTail(
  real: string,
  beforeRev: LedgerRevision,
  invalidates: TailInvalidates,
  side?: { before: SideStamps; assetsPath: string; repoRoot: string; plansDir: string },
): LedgerRevision | null {
  try {
    if (suffixesOf(real).some(BAD_SIDE)) return null;
  } catch {
    return null;
  }
  if (side !== undefined) {
    const now = captureSideStamps(side.assetsPath, side.repoRoot, real, side.plansDir);
    if (now.defer !== side.before.defer || now.stamp !== side.before.stamp) return null;
  }
  const rev = captureLedgerRevision(real);
  return unaffectedTail(beforeRev, rev, real, invalidates) ? rev : null;
}
