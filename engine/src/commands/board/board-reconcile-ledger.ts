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
type Wanted = Map<string, Set<number>>;
type LedgerPlan = { wanted: Wanted; signatures: string[]; oldest: string | undefined };
function wantedIssues(rows: Rows, id: idMod.BacklogIdentity, repos: Set<string>, now: number) {
  const wanted = new Map<string, Set<number>>(),
    byName = new Map<string, string | null>();
  for (const r of repos) {
    const k = id.repository(r);
    if (k !== null) byName.set(k, byName.has(k) ? null : r);
  }
  for (const { row } of rows) {
    const parsed = idMod.issueRef(idMod.storedIssue(row.issue), true);
    const at = parsed === null ? null : backlogMicros(row.ts);
    if (parsed === null || at === null || at > now) continue;
    const k = id.repository(row.repo === "" ? "." : row.repo);
    const repo = idMod.forgeRepo(parsed[0]) ?? (k === null ? null : (byName.get(k) ?? null));
    if (repo === null || (id.forgeTarget !== null && repo !== id.forgeTarget)) continue;
    (wanted.get(repo) ?? wanted.set(repo, new Set()).get(repo))?.add(parsed[1]);
  }
  return wanted;
}
function oldestSignal(rows: Rows, now: number, win: unknown): string | undefined {
  const limit = (typeof win === "number" && Number.isFinite(win) && win > 0 ? win : 7) * 86_400e6;
  let oldest = Infinity;
  for (const { row } of rows) {
    if (row.event !== "friction" || !validSignature(row.signature)) continue;
    if (rowTruthy(row.unlinked) || rowTruthy(row.issue)) continue;
    const at = backlogMicros(row.ts);
    if (at !== null && ageMicros(now, at) >= 0 && ageMicros(now, at) <= limit)
      oldest = Math.min(oldest, at);
  }
  return oldest === Infinity
    ? undefined
    : new Date(Math.floor(oldest / 1000)).toISOString().slice(0, 10);
}
/** Ledger issues use the forge directly. A row's ref is evidence for the shared ranker. */
export function ledgerReconcile(
  rows: Rows,
  assets: YamlMap | undefined,
  plans: readonly string[],
  explicit: string | undefined,
  at: Instant,
  origin: () => string | null,
): LedgerPlan {
  try {
    const aliases = assets ? repoAliases(assets) : new Map();
    const id = new idMod.BacklogIdentity(explicit ?? "", aliases, []);
    const repos = new Set(explicit === undefined ? plans : [explicit]);
    const signals = rows.some(({ row }) => rowTruthy(row.signature));
    const inferred = repos.size === 0 && signals ? origin() : null;
    if (inferred !== null) repos.add(inferred);
    const wanted = wantedIssues(rows, id, repos, at.micros);
    const signatures =
      explicit === undefined && !signals ? [] : [...new Set([...repos, ...wanted.keys()])];
    const win = assets ? preference(assets, "backlog.blocking_window_days") : undefined;
    const oldest = signatures.length === 0 ? undefined : oldestSignal(rows, at.micros, win);
    return { wanted, signatures, oldest };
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
    if (nums !== undefined)
      for (const n of [...nums].sort((a, b) => a - b))
        if (!states.has(`${repo}#${n}`)) missing.push(`${repo}#${n}`);
  }
  return missing.length === 0 ? [] : ["forge reconciliation incomplete for " + missing.join(", ")];
}
