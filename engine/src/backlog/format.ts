import { CAP, more, parseInstant, PLAN_LINE_MAX, width } from "../supervision/text.ts";
import { rowTruthy } from "./distinct.ts";
import type { Item } from "./evidence-item.ts";
import type { loadBacklog } from "./host.ts";
import { UnsupportedBacklog, type IssueKey } from "./identity.ts";
import { decayText, ranked, type Finished } from "./score.ts";
import { ageMicros } from "./timestamp.ts";

type Backlog = ReturnType<typeof loadBacklog>;
type RankedItem = Finished<Item>;

type LineItem = {
  ref: Readonly<IssueKey>;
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

function capped(lines: string[], limit: number, full: boolean): string[] {
  return full || lines.length <= limit
    ? lines
    : [...lines.slice(0, limit), more(lines.length - limit)];
}

function stateNote(backlog: Backlog, items: readonly RankedItem[]): string {
  let closed = 0;
  let unknown = 0;
  for (const [key, reason] of backlog.evidence.excluded.values()) {
    if ((backlog.plan ?? "") !== "" || key[0] !== backlog.identity.target) continue;
    if (reason === "closed") closed++;
    else unknown++;
  }
  const counts = [];
  if (closed > 0) counts.push(`${closed} closed`);
  if (unknown > 0) counts.push(`${unknown} without a forge observation`);
  const notes = counts.length > 0 ? ["backlog: skipped " + counts.join(", ")] : [];
  const stale = items.filter(
    (item) =>
      item.scope.length > 0 && (item.staleState === "closed" || item.staleState === "merged"),
  ).length;
  if (stale > 0) notes.push(`${stale} plan issue(s) with a stale forge closure`);
  if (unknown > 0 || items.some((item) => item.staleState !== ""))
    notes.push("add issue refs to a plan and run orch.py board --reconcile");
  return notes.join("; ");
}

/** `retro_advice`: the one backlog line a retro report carries, or "". */
export function retroAdvice(
  backlog: Backlog,
  rows: readonly (readonly [number, Record<string, unknown>])[],
): string {
  const { identity, plan, prefs, global, evidence } = backlog;
  const scoring = { threshold: prefs.threshold, weights: prefs.weights };
  const result = ranked(evidence.items, scoring, global, identity.target, plan);
  if (result.status === "unsupported") throw new UnsupportedBacklog(result.reason);
  const note = stateNote(backlog, result.items);
  const top = result.items[0];
  if (top === undefined) return note;
  const stale = top.staleState !== "";
  const reference = `backlog: #${top.ref[1]}${stale ? " (unverified)" : ""}`;
  if (stale) return `${reference}; add issue refs to a plan and run orch.py board --reconcile`;
  const matches = new Set<string>();
  for (const [at, row] of rows) {
    if (rowTruthy(row.issue)) continue;
    const match = evidence.match(row, at);
    if (match !== undefined) matches.add(match);
  }
  const found = result.items.find(
    (item) => item.staleState === "" && matches.has(JSON.stringify(item.ref)),
  );
  return found === undefined
    ? reference
    : `${reference}; use log --event friction --issue '#${found.ref[1]}' for matching new occurrences`;
}

function compareKeys(a: IssueKey, b: IssueKey): number {
  if (a[0] === b[0]) return a[1] - b[1];
  if (a[0] === null || b[0] === null)
    throw new UnsupportedBacklog("missing refs have incomparable repository keys");
  return a[0] < b[0] ? -1 : 1;
}

function missingNotes(
  backlog: Backlog,
  items: readonly RankedItem[],
  enabled: boolean,
  command: (repo?: string) => string,
): string[] {
  const groups = new Map<string, string[]>();
  const unknown: string[] = [];
  const missing = [...backlog.evidence.missing.values()].sort(([a], [b]) => compareKeys(a, b));
  const scoped = new Set(items.map(({ ref }) => JSON.stringify(ref)));
  for (const [key, repo] of missing) {
    if (
      !scoped.has(JSON.stringify(key)) &&
      ((backlog.plan ?? "") !== "" || key[0] !== backlog.identity.target)
    )
      continue;
    const ref = `#${key[1]}`;
    if (repo === null || repo === "") unknown.push(ref);
    else {
      const group = enabled ? "" : repo;
      const refs = groups.get(group) ?? [];
      refs.push(repo + ref);
      groups.set(group, refs);
    }
  }
  const notes = [...groups.keys()]
    .sort()
    .map(
      (repo) =>
        `missing forge observation for ${groups.get(repo)?.join(", ")}; run ${command(repo || undefined)}`,
    );
  if (unknown.length > 0)
    notes.push(
      enabled
        ? `identify the repository for ${unknown.join(", ")}; add qualified refs to a plan and run orch.py board --reconcile`
        : `missing forge observation for ${unknown.join(", ")}; run orch.py board --reconcile --forge-repo <owner/repo> for the repository`,
    );
  return notes;
}

function line(item: RankedItem, backlog: Backlog): string {
  const quiet =
    item.opened !== null &&
    item.windowCount === 0 &&
    ageMicros(backlog.now, item.opened) / 1e6 / 86400 >= backlog.prefs.blockingWindowDays;
  let label = `#${item.ref[1]}: `;
  if (item.staleState !== "") label += "unverified, ";
  if (quiet) label += "quiet, ";
  if (item.issueReach === "skill") label += "skill reach, ";
  if (item.signatures.size > 0 && item.occurrences > 0 && item.lastSeen !== null) {
    const lastSeen = parseInstant(item.lastSeenSource);
    if (lastSeen === undefined) throw new UnsupportedBacklog("last seen timestamp needs Python");
    const issue = `https://github.com/${item.qualified}/issues/${item.ref[1]}`;
    return (
      label +
      `${item.windowCount} occurrence(s), decay ${decayText(item.recurrence)}, last seen ${lastSeen.iso} | ${issue}`
    );
  }
  return label + (item.reasons.length > 0 ? item.reasons.join(", ") : "no ranking signals");
}

export function formatBacklog(
  backlog: Backlog,
  full: boolean,
  command: (repo?: string) => string,
): string[] {
  const { identity, plan, priorityEnabled: enabled, prefs, global, evidence } = backlog;
  // A literal, not a narrowing: scriptc would copy the wider record implicitly.
  const scoring = { threshold: prefs.threshold, weights: prefs.weights };
  const result = ranked(evidence.items, scoring, global, identity.target, plan);
  if (result.status === "unsupported") throw new UnsupportedBacklog(result.reason);
  const items = result.items;
  const state = stateNote(backlog, items);
  const notes = capped(missingNotes(backlog, items, enabled, command), 3, full);
  if (state !== "") notes.unshift(state);
  const output = notes.map(
    (note) =>
      "note: " +
      (!enabled && !full && width(note) > PLAN_LINE_MAX - 6
        ? "rerun backlog with --full to show all missing forge refs and reconciliation commands"
        : note),
  );
  const details = items.map((item) => line(item, backlog));
  output.push(...capped(details, CAP - notes.length, full));
  const next = items.find((item) => item.canDispatch);
  output.push(next === undefined ? "action: none" : `action: dispatch #${next.ref[1]} next`);
  return output;
}
