import { rowTruthy, validSignature } from "../../backlog/distinct.ts";
import {
  BacklogIdentity,
  forgeRepo,
  issueRef,
  storedIssue,
  UnsupportedBacklog,
} from "../../backlog/identity.ts";
import { ageMicros, backlogMicros } from "../../backlog/timestamp.ts";
import { preference } from "../../core/assets.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { repoAliases } from "../landing/identity.ts";
import type { ForgeState, Instant } from "../plans/forge-cache.ts";
import { deferNow } from "../shared/result.ts";
import type { rankingRows } from "./extras-ledger.ts";

type Rows = ReturnType<typeof rankingRows>;
const DAY_SECONDS = 86_400;

function repositoryIndex(repos: ReadonlySet<string>, identity: BacklogIdentity) {
  const byName = new Map<string, string | null>();
  for (const repo of repos) {
    const name = identity.repository(repo);
    if (name !== null) byName.set(name, byName.has(name) ? null : repo);
  }
  return byName;
}

function wantedIssues(
  rows: Rows,
  identity: BacklogIdentity,
  repos: ReadonlySet<string>,
  now: number,
) {
  const wanted = new Map<string, Set<number>>();
  const byName = repositoryIndex(repos, identity);
  for (const { row } of rows) {
    const parsed = issueRef(storedIssue(row.issue), true);
    if (parsed === null) continue;
    const at = backlogMicros(row.ts);
    if (at === null || at > now) continue;
    const [qualified, number] = parsed;
    const name = identity.repository(row.repo === "" ? "." : row.repo);
    const repo = forgeRepo(qualified) ?? (name === null ? null : byName.get(name));
    if (
      repo === undefined ||
      repo === null ||
      (identity.forgeTarget !== null && repo !== identity.forgeTarget)
    )
      continue;
    const numbers = wanted.get(repo) ?? new Set<number>();
    numbers.add(number);
    wanted.set(repo, numbers);
  }
  return wanted;
}

function oldestSignal(rows: Rows, now: number, window: unknown): string | undefined {
  const days = typeof window === "number" && Number.isFinite(window) && window > 0 ? window : 7;
  let oldest = Infinity;
  for (const { row } of rows) {
    if (
      row.event !== "friction" ||
      !validSignature(row.signature) ||
      rowTruthy(row.unlinked) ||
      rowTruthy(row.issue)
    )
      continue;
    const at = backlogMicros(row.ts);
    if (at === null) continue;
    const age = ageMicros(now, at) / 1e6;
    if (age >= 0 && age <= days * DAY_SECONDS) oldest = Math.min(oldest, at);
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
): { wanted: Map<string, Set<number>>; signatures: string[]; oldest: string | undefined } {
  try {
    const identity = new BacklogIdentity(
      explicit ?? "",
      assets === undefined ? new Map() : repoAliases(assets),
      [],
    );
    const repos = new Set(explicit === undefined ? plans : [explicit]);
    const signals = rows.some(({ row }) => rowTruthy(row.signature));
    if (repos.size === 0 && signals) {
      const inferred = origin();
      if (inferred !== null) repos.add(inferred);
    }
    const wanted = wantedIssues(rows, identity, repos, at.micros);
    const signatures =
      explicit === undefined && !signals ? [] : [...new Set([...repos, ...wanted.keys()])];
    const window =
      assets === undefined ? undefined : preference(assets, "backlog.blocking_window_days");
    return {
      wanted,
      signatures,
      oldest: signatures.length === 0 ? undefined : oldestSignal(rows, at.micros, window),
    };
  } catch (error) {
    if (error instanceof UnsupportedBacklog) deferNow(error.message);
    throw error;
  }
}

export function missingLedgerIssues(
  wanted: ReadonlyMap<string, ReadonlySet<number>>,
  states: ReadonlyMap<string, ForgeState>,
): string[] {
  const missing: string[] = [];
  for (const repo of [...wanted.keys()].sort()) {
    const numbers = wanted.get(repo);
    if (numbers === undefined) continue;
    for (const number of [...numbers].sort((a, b) => a - b)) {
      const ref = `${repo}#${number}`;
      if (!states.has(ref)) missing.push(ref);
    }
  }
  return missing.length === 0 ? [] : ["forge reconciliation incomplete for " + missing.join(", ")];
}
