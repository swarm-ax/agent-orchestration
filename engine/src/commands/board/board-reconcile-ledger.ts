// Phase 2 (`orch_backlog_board._reconcile_board`) ledger issue and signature collection.
import { rowTruthy, validSignature } from "../../backlog/distinct.ts";
import * as idMod from "../../backlog/identity.ts";
import { ageMicros, backlogMicros } from "../../backlog/timestamp.ts";
import { preference } from "../../core/assets.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { repoAliases } from "../landing/identity.ts";
import type { ForgeState, Instant } from "../plans/forge-cache.ts";
import { deferNow } from "../shared/result.ts";
import type { rankingRows } from "./extras-ledger.ts";

type Rows = ReturnType<typeof rankingRows>;
type Row = Rows[number]["row"];

function addWantedIssue(
  row: Row,
  id: idMod.BacklogIdentity,
  byName: ReadonlyMap<string, string | null>,
  nowMicros: number,
  wanted: Map<string, Set<number>>,
): void {
  const parsed = idMod.issueRef(idMod.storedIssue(row.issue), true);
  const stamp = parsed === null ? null : backlogMicros(row.ts);
  if (parsed === null || stamp === null || stamp > nowMicros) return;
  const k = id.repository(row.repo === "" ? "." : row.repo);
  const repo = idMod.forgeRepo(parsed[0]) ?? (k === null ? null : (byName.get(k) ?? null));
  if (repo === null || (id.forgeTarget !== null && repo !== id.forgeTarget)) return;
  (wanted.get(repo) ?? wanted.set(repo, new Set()).get(repo))?.add(parsed[1]);
}

function signalTime(row: Row, nowMicros: number, limit: number): number | undefined {
  if (
    row.event !== "friction" ||
    !validSignature(row.signature) ||
    rowTruthy(row.unlinked) ||
    rowTruthy(row.issue)
  )
    return undefined;
  const ts = backlogMicros(row.ts);
  return ts !== null && ageMicros(nowMicros, ts) >= 0 && ageMicros(nowMicros, ts) <= limit
    ? ts
    : undefined;
}

function windowLimitMicros(assets: YamlMap | undefined): number {
  const win = assets ? preference(assets, "backlog.blocking_window_days") : undefined;
  return (typeof win === "number" && Number.isFinite(win) && win > 0 ? win : 7) * 86_400e6;
}

export function ledgerReconcile(
  rows: Rows,
  assets: YamlMap | undefined,
  plans: readonly string[],
  explicit: string | undefined,
  at: Instant,
): { wanted: Map<string, Set<number>>; signatures: string[]; oldest: string | undefined } {
  try {
    const id = new idMod.BacklogIdentity(
      explicit ?? "",
      assets ? repoAliases(assets) : new Map(),
      [],
    );
    const repos = new Set(explicit === undefined ? plans : [explicit]);
    const wanted = new Map<string, Set<number>>();
    const byName = new Map<string, string | null>();
    for (const r of repos) {
      const k = id.repository(r);
      if (k !== null) byName.set(k, byName.has(k) ? null : r);
    }
    const limit = windowLimitMicros(assets);
    let oldest = Infinity,
      signals = false;
    for (const { row } of rows) {
      if (rowTruthy(row.signature)) signals = true;
      addWantedIssue(row, id, byName, at.micros, wanted);
      const ts = signalTime(row, at.micros, limit);
      if (ts !== undefined) oldest = Math.min(oldest, ts);
    }
    if (explicit === undefined && repos.size === 0 && signals)
      deferNow("backlog reconciliation needs Python");
    const signatures =
      explicit === undefined && !signals ? [] : [...new Set([...repos, ...wanted.keys()])];
    const oldestDay =
      signatures.length === 0 || oldest === Infinity
        ? undefined
        : new Date(Math.floor(oldest / 1000)).toISOString().slice(0, 10);
    return { wanted, signatures, oldest: oldestDay };
  } catch (error) {
    if (error instanceof idMod.UnsupportedBacklog) deferNow(error.message);
    throw error;
  }
}

export function missingLedgerIssues(
  wanted: ReadonlyMap<string, ReadonlySet<number>>,
  states: ReadonlyMap<string, ForgeState>,
): string[] {
  const missing: string[] = [];
  for (const repo of [...wanted.keys()].sort()) {
    const nums = wanted.get(repo);
    if (nums === undefined) continue;
    for (const n of [...nums].sort((a, b) => a - b))
      if (!states.has(`${repo}#${n}`)) missing.push(`${repo}#${n}`);
  }
  return missing.length === 0 ? [] : ["forge reconciliation incomplete for " + missing.join(", ")];
}
