import { itemConfig, type PriorityConfig } from "../../backlog/config.ts";
import { decayText, effectivePriority } from "../../backlog/score.ts";
import { deferNow } from "../shared/result.ts";

export { effectivePriority, itemConfig };

type Ref = readonly [repo: string | null, number: number];
type Missing = readonly [ref: Ref, repo: string | null];
type Command = (repo?: string) => string;

/** Notes for missing observations in the same order as Python's tuple sort. */
export function missingNotes(
  missing: readonly Missing[],
  ranked: readonly Ref[],
  target: string | null,
  priorityEnabled: boolean,
  plan: boolean,
  command: Command,
): string[] {
  if (missing.some(([[repo]]) => repo === null))
    deferNow("missing reference ordering needs Python");
  const keys = new Set(ranked.map((ref) => JSON.stringify(ref)));
  const selected = [...missing]
    .sort((a, b) => {
      const ar = a[0][0] ?? "",
        br = b[0][0] ?? "";
      return ar < br ? -1 : ar > br ? 1 : a[0][1] - b[0][1];
    })
    .filter(([ref]) => keys.has(JSON.stringify(ref)) || (!plan && ref[0] === target));
  const known = selected.filter(([, repo]) => repo !== null && repo !== "");
  const unknown = selected
    .filter(([, repo]) => repo === null || repo === "")
    .map(([[, n]]) => `#${n}`);
  const notes: string[] = [];
  if (priorityEnabled) {
    if (known.length)
      notes.push(
        `missing forge observation for ${known.map(([[, n], repo]) => `${repo}#${n}`).join(", ")}; run ${command()}`,
      );
    if (unknown.length)
      notes.push(
        `identify the repository for ${unknown.join(", ")}; add qualified refs to a plan and run orch.py board --reconcile`,
      );
  } else {
    const grouped = new Map<string, string[]>();
    for (const [[, n], repo] of known) {
      if (repo === null) continue;
      const refs = grouped.get(repo) ?? [];
      refs.push(`${repo}#${n}`);
      grouped.set(repo, refs);
    }
    for (const repo of [...grouped.keys()].sort())
      notes.push(
        `missing forge observation for ${grouped.get(repo)?.join(", ")}; run ${command(repo)}`,
      );
    if (unknown.length)
      notes.push(
        `missing forge observation for ${unknown.join(", ")}; run orch.py board --reconcile --forge-repo <owner/repo> for the repository`,
      );
  }
  return notes;
}

export function targetConfig(
  target: string | null,
  forgeTarget: string | null,
  policyRepo: string | null,
  policyForge: string | null,
  local: PriorityConfig,
  global: PriorityConfig,
): PriorityConfig {
  return policyRepo !== null &&
    policyRepo !== "" &&
    policyRepo === target &&
    (forgeTarget === null || forgeTarget === "" || forgeTarget === policyForge)
    ? local
    : global;
}

type LineItem = {
  ref: Ref;
  qualified: string;
  staleState: string;
  issueReach: string;
  signatures: ReadonlySet<string>;
  occurrences: number;
  lastSeen: string | null;
  windowCount: number;
  recurrence: number;
  reasons: readonly string[];
};

export function backlogLine(item: LineItem, quiet: boolean): string {
  let label = `#${item.ref[1]}: ` + (item.staleState ? "unverified, " : "");
  if (quiet) label += "quiet, ";
  if (item.issueReach === "skill") label += "skill reach, ";
  if (
    item.signatures.size > 0 &&
    item.occurrences !== 0 &&
    item.lastSeen !== null &&
    item.lastSeen !== ""
  )
    return `${label}${item.windowCount} occurrence(s), decay ${decayText(item.recurrence)}, last seen ${item.lastSeen} | https://github.com/${item.qualified}/issues/${item.ref[1]}`;
  return label + (item.reasons.length ? item.reasons.join(", ") : "no ranking signals");
}

/** Reconciliation and the complete ranking orchestration are not ported yet. */
export function boardRanking(): never {
  return deferNow("board backlog ranking and reconciliation need Python");
}

/** Board snapshots and plan read errors still use the Python reader. */
export function loadPlans(): never {
  return deferNow("board backlog plan snapshots need Python");
}
