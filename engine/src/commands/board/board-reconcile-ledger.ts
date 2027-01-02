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
    const win = assets ? preference(assets, "backlog.blocking_window_days") : undefined;
    const limit = (typeof win === "number" && Number.isFinite(win) && win > 0 ? win : 7) * 86_400e6;
    let oldest = Infinity,
      signals = false;
    for (const { row } of rows) {
      if (rowTruthy(row.signature)) signals = true;
      const parsed = idMod.issueRef(idMod.storedIssue(row.issue), true);
      const stamp = parsed === null ? null : backlogMicros(row.ts);
      if (parsed !== null && stamp !== null && stamp <= at.micros) {
        const k = id.repository(row.repo === "" ? "." : row.repo);
        const repo = idMod.forgeRepo(parsed[0]) ?? (k === null ? null : (byName.get(k) ?? null));
        if (repo !== null && (id.forgeTarget === null || repo === id.forgeTarget))
          (wanted.get(repo) ?? wanted.set(repo, new Set()).get(repo))?.add(parsed[1]);
      }
      if (
        row.event === "friction" &&
        validSignature(row.signature) &&
        !rowTruthy(row.unlinked) &&
        !rowTruthy(row.issue)
      ) {
        const ts = backlogMicros(row.ts);
        if (ts !== null && ageMicros(at.micros, ts) >= 0 && ageMicros(at.micros, ts) <= limit)
          oldest = Math.min(oldest, ts);
      }
    }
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
  for (const repo of [...wanted.keys()].sort())
    for (const n of [...(wanted.get(repo) ?? [])].sort((a, b) => a - b))
      if (!states.has(`${repo}#${n}`)) missing.push(`${repo}#${n}`);
  return missing.length === 0 ? [] : ["forge reconciliation incomplete for " + missing.join(", ")];
}
