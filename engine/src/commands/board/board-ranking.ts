import { admitBacklogConfig, type PriorityConfig, type Weights } from "../../backlog/config.ts";
import { ageDays, type Decay, type Item } from "../../backlog/evidence-item.ts";
import { attributeBacklog } from "../../backlog/evidence.ts";
import { decodeForgeCache } from "../../backlog/forge-cache.ts";
import { backlogLine } from "../../backlog/format.ts";
import {
  BacklogIdentity,
  forgeRepo,
  UnsupportedBacklog,
  type Row,
} from "../../backlog/identity.ts";
import { projectPlanEvidence, type BacklogPlanRecords } from "../../backlog/plans.ts";
import { ranked, weightedEvidence, type Finished } from "../../backlog/score.ts";
import { parseInstant, PLAN_LINE_MAX, shellQuote, shown } from "../../supervision/text.ts";
import { deferNow } from "../shared/result.ts";

type Entry = readonly [position: number, row: Row];
type RankedItem = Finished<Item>;
/** Copied out of `Decay` and `Item`: a compiled build takes a ranked item for no class instance. */
type Evidence = {
  windowCount: number;
  lastSeen: number | null;
  lastSeenSource: string;
  closedRef: string;
};
type Recurring = {
  label: string;
  evidence: Evidence;
  score: number;
  stamp: number;
  signal: boolean;
};
type RetryFlags = {
  repoDir?: string;
  assets?: string | undefined;
  ledger?: string;
  plansDir?: string | undefined;
  now?: string | undefined;
  harness?: string;
};

export type BoardRankingInput = {
  /** Backlog ledger rows in read order, with Python's zero-based positions. */
  entries: readonly Entry[];
  /** Original JSON by position for rows with integer-sensitive fields. */
  ledgerSources?: ReadonlyMap<number, string>;
  /** Wide-row plans parsed for backlog evidence, keyed by the board record's name. */
  plans: BacklogPlanRecords;
  assetsText: string;
  forgeCache?: Uint8Array;
  /** The already-resolved repository policy binding, when a Priority section applies. */
  policy?: { repo: string | null; forge: string | null; config: PriorityConfig };
  now: number; // UTC epoch microseconds.
  options: { reconcile: boolean };
  flags?: {
    full?: boolean;
    mine?: boolean;
    reconcile?: boolean;
    /** Board's --forge-repo. The caller applies the board --repo plan filter. */
    repo?: string;
    retry?: RetryFlags | undefined;
  };
  locale?: Readonly<Record<string, string | undefined>>;
};

export type BoardRankingResult = {
  lines: string[];
  notes: string[];
  proposal: [label: string, closedRef: string | null] | null;
  entries: readonly Entry[];
};

function prepareEntries(entries: readonly Entry[], sources: BoardRankingInput["ledgerSources"]) {
  return entries.map(([position, row]) => {
    const source = sources?.get(position);
    if (
      source === undefined &&
      ((row.event === "filing" && Array.isArray(row.rows)) ||
        (row.event === "dispatch-hold" && typeof row.hold_dedupe_minutes === "number"))
    )
      deferNow("board ledger integer spelling needs Python");
    return { line: position + 1, row, source: source ?? "" };
  });
}

function isoLastSeen(item: Evidence): string {
  const instant = parseInstant(item.lastSeenSource);
  if (instant === undefined || instant.micros !== item.lastSeen)
    deferNow("board ranking timestamp needs Python");
  return instant.iso;
}

function recurringItem(
  label: string,
  evidence: Evidence,
  score: number,
  signal: boolean,
): Recurring {
  if (evidence.lastSeen === null || !Number.isFinite(score))
    deferNow("board recurrence score or timestamp needs Python");
  // Python sorts on datetime.timestamp(), a float in seconds.
  return { label, evidence, score, stamp: evidence.lastSeen / 1e6, signal };
}

function recurringItems(
  items: readonly RankedItem[],
  signals: ReadonlyMap<string, Decay>,
  threshold: number,
  weights: Weights,
): Recurring[] {
  const result = items
    .filter((item) => item.windowCount > 1)
    .map((item) => {
      const [repo, n] = item.ref;
      const label = item.qualified
        ? `https://github.com/${item.qualified}/issues/${n}`
        : `${repo ?? "None"}#${n}`;
      return recurringItem(
        label,
        {
          windowCount: item.windowCount,
          lastSeen: item.lastSeen,
          lastSeenSource: item.lastSeenSource,
          closedRef: item.closedRef,
        },
        item.score,
        false,
      );
    });
  signals.forEach((signal, signature) => {
    if (signal.windowCount < (signal.closedRef ? 1 : Math.min(2, threshold))) return;
    const score = weightedEvidence(weights, signal.recurrence, 0, 0, 0);
    const { windowCount, lastSeen, lastSeenSource, closedRef } = signal;
    result.push(
      recurringItem(signature, { windowCount, lastSeen, lastSeenSource, closedRef }, score, true),
    );
  });
  return result.sort(
    (a, b) =>
      b.score - a.score ||
      b.stamp - a.stamp ||
      (a.label < b.label ? -1 : Number(a.label > b.label)),
  );
}

function recurringLine({ label, evidence }: Recurring, full: boolean): string {
  const prefix = "recurring: ";
  const detail = ` | ${evidence.windowCount} occurrence(s) | last seen ${isoLastSeen(evidence)}`;
  return (
    prefix + (full ? label : shown(label, PLAN_LINE_MAX - prefix.length - detail.length)) + detail
  );
}

function retryCommand(repo: string, flags: RetryFlags | undefined): string {
  const { harness, repoDir, assets, ledger, plansDir, now } = flags ?? {};
  const command = ["orch.py"];
  if (harness !== undefined && harness !== "") command.push("--harness", harness);
  command.push("backlog", "--repo", repo, "--full");
  const preserved = [
    ["--repo-dir", repoDir],
    ["--assets", assets],
    ["--ledger", ledger],
    ["--plans-dir", plansDir],
    ["--now", now],
  ] as const;
  for (const [flag, value] of preserved) if (value !== undefined) command.push(flag, value);
  return command.map(shellQuote).join(" ");
}

function priorityNotes(
  items: readonly RankedItem[],
  identity: BacklogIdentity,
  flags: RetryFlags | undefined,
): string[] {
  const promoted = items.filter((item) => {
    if (!item.qualified || !item.filedPriority || !item.effectivePriority) return false;
    if (item.effectivePriority >= item.filedPriority) return false;
    const [state, fresh] = identity.observation(item.qualified.toLowerCase(), item.ref);
    return state === "open" && fresh;
  });
  const lines = promoted
    .slice(0, 3)
    .map(
      (item) =>
        `note: priority: ${item.qualified}#${item.ref[1]} | filed ${item.filedPriority} | effective ${item.effectivePriority}`,
    );
  if (promoted.length > 3) {
    const repos = new Set(promoted.slice(3).map((item) => item.qualified));
    const commands = [...repos].map((repo) => retryCommand(repo, flags));
    lines.push(`note: priority: +${promoted.length - 3} more (run ${commands.join("; ")})`);
  }
  return lines;
}

function mineLines(
  items: readonly RankedItem[],
  input: BoardRankingInput,
  global: PriorityConfig,
  quiet: (item: RankedItem) => boolean,
): string[] {
  if (input.flags?.mine !== true || input.plans.size === 0) return [];
  const owned = items.filter(
    (item) => (item.config ?? global).enabled && item.scope.some((name) => input.plans.has(name)),
  );
  const lines = owned.slice(0, 3).map((item) => {
    const lastSeen =
      item.signatures.size && item.occurrences && item.lastSeen !== null ? isoLastSeen(item) : null;
    const {
      ref,
      qualified,
      staleState,
      issueReach,
      signatures,
      occurrences,
      windowCount,
      recurrence,
      reasons,
    } = item;
    return (
      "backlog: " +
      backlogLine(
        {
          ref,
          qualified,
          staleState,
          issueReach,
          signatures,
          occurrences,
          windowCount,
          recurrence,
          reasons,
          lastSeen,
        },
        quiet(item),
      )
    );
  });
  const top = owned.find((item) => item.canDispatch);
  if (top !== undefined) lines.push(`backlog: action: dispatch #${top.ref[1]} next`);
  return lines;
}

function quietLine(
  items: readonly RankedItem[],
  quiet: (item: RankedItem) => boolean,
): string | null {
  const refs = items.filter((item) => item.qualified !== "" && quiet(item));
  if (refs.length === 0) return null;
  const labels = refs.slice(0, 3).map((item) => `${item.qualified}#${item.ref[1]}`);
  const extra = refs.length > 3 ? ` (+${refs.length - 3} more)` : "";
  return `quiet: ${labels.join(", ")}${extra}`;
}

function projectRanking(
  input: BoardRankingInput,
  config: ReturnType<typeof admitBacklogConfig>,
  cache: ReturnType<typeof decodeForgeCache>,
  identity: BacklogIdentity,
): BoardRankingResult {
  const { entries, now, flags } = input;
  const { prefs, global, planDefaults } = config;
  const plans = projectPlanEvidence(
    input.plans,
    identity,
    planDefaults.repo,
    prefs.forgeBatchSize,
    input.locale ?? {},
  );
  const evidence = attributeBacklog(prepareEntries(entries, input.ledgerSources), {
    aliases: config.aliases,
    routes: config.routes,
    repo: identity.forgeTarget ?? "",
    cache,
    now,
    prefs,
    global,
    ...(input.policy === undefined ? {} : { policy: input.policy }),
    plans,
  });
  const result = ranked(
    evidence.items,
    { weights: prefs.weights, threshold: prefs.threshold },
    global,
    identity.target,
  );
  if (result.status === "unsupported") deferNow(result.reason);
  const { items } = result;
  const recurring = recurringItems(items, evidence.signals, prefs.threshold, prefs.weights);
  const lines = recurring.slice(0, 3).map((item) => recurringLine(item, flags?.full === true));
  const quiet = (item: RankedItem) =>
    item.opened !== null &&
    item.windowCount === 0 &&
    ageDays(now, item.opened) >= prefs.blockingWindowDays;
  lines.push(
    ...priorityNotes(items, identity, flags?.retry),
    ...mineLines(items, input, global, quiet),
  );
  const idle = quietLine(items, quiet);
  if (idle !== null) lines.push(idle);
  const next = recurring.find(
    ({ signal, evidence: item }) =>
      signal && item.windowCount >= (item.closedRef ? 1 : prefs.threshold),
  );
  const proposal: BoardRankingResult["proposal"] =
    next === undefined ? null : [next.label, next.evidence.closedRef || null];
  return { lines, notes: [], proposal, entries };
}

export function boardRanking(input: BoardRankingInput): BoardRankingResult {
  if (input.flags?.reconcile === true || input.options.reconcile)
    deferNow("board reconciliation needs Python");
  if (!Number.isSafeInteger(input.now)) deferNow("board ranking clock needs Python");
  try {
    const config = admitBacklogConfig(input.assetsText);
    if (input.plans.size && config.planDefaults.customStates)
      deferNow("board ranking plan states need Python");
    const cache = decodeForgeCache(input.forgeCache, input.now, config.prefs.forgeCacheTtlSeconds);
    const repo = forgeRepo(input.flags?.repo ?? null) ?? "";
    const identity = new BacklogIdentity(
      repo,
      config.aliases,
      cache.states.map((s) => ({ repo: s.repo, number: s.number, state: s.state, fresh: s.fresh })),
    );
    return projectRanking(input, config, cache, identity);
  } catch (error) {
    if (error instanceof UnsupportedBacklog) deferNow(error.message);
    throw error;
  }
}
