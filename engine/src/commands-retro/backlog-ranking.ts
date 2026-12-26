import { posix } from "node:path";

import { seconds, type Plan, type Row as PlanRow } from "../commands/board/board-plans.ts";
import { get, truthy, type Row } from "../commands/retro/ledger.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow } from "./types.ts";
const ATTRIBUTION = pythonRegex(
  String.raw`^(?:filing|retro-upstream|select|review-round|review-cap|gate|escalate|dispatch(?:-hold|-exempt)?|(?<model>model-(?:open|rollback|snapshot|drift)|capability-quarantine|effort-promotion))\Z`,
);
const DAY = 86400;
const VERIFY = "add issue refs to a plan and run orch.py board --reconcile";
const FORGE = pythonRegex(String.raw`^[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+\Z`, "i");
const ISSUE = pythonRegex(String.raw`^(?:([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)#|#)([1-9][0-9]{0,9})\Z`);
export const forgeRepo = (raw: string): string | undefined =>
  FORGE.test(raw) && !pythonRegex(String.raw`/\.{1,2}\Z`).test(raw) ? raw.toLowerCase() : undefined;
function repoKey(raw: string): string {
  const path = posix.normalize(raw.trim().replace(pythonRegex(String.raw`[/\\]+\Z`), ""));
  const key = path.split(pythonRegex(String.raw`[/\\]`)).at(-1) ?? "";
  return key || "unknown";
}
function repository(aliases: ReadonlyMap<string, string>, raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw === "") return undefined;
  if (pythonRegex("[^ -~]").test(raw)) deferNow("repository casefold needs Python");
  let key = repoKey(raw);
  for (let hops = 0; aliases.has(key); hops++) {
    if (hops >= aliases.size) deferNow("repository alias cycle needs Python");
    key = aliases.get(key) ?? key;
  }
  return key.toLowerCase();
}
export function repoAliases(values: ReadonlyMap<unknown, unknown>): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const [from, to] of values)
    if (typeof from === "string" && from.trim() && typeof to === "string") {
      if (pythonRegex("[^ -~]").test(from + to)) deferNow("repository casefold needs Python");
      const target = repoKey(to);
      if (![".", "..", "unknown"].includes(target)) aliases.set(repoKey(from), target);
    }
  return aliases;
}
export type Observation = { state: string; fresh: boolean; opened?: number };
export type RankingInput = {
  repo: string;
  aliases: ReadonlyMap<string, string>;
  plans: readonly Plan[];
  rows: readonly Row[];
  observations: ReadonlyMap<string, Observation>;
  now: number;
};
type RankedIssue = { number: number; score: number; line: string; dispatchable: boolean };
export type BacklogRanking = {
  issues: RankedIssue[];
  note: string;
  missing: string[];
  unidentified: string[];
};
type Issue = { ref: string; number: number };
class Candidate {
  readonly issue: Issue;
  stale = false;
  opened: number | undefined;
  ready: boolean[] = [];
  blocked = new Set<string>();
  owners = new Set<string>();
  repos = new Set<string>();
  threads = new Set<string>();
  count = 0;
  recent = false;
  decay = 0;
  severity = 0;
  effort = 0;
  risk = 0;
  constructor(identity: Issue) {
    this.issue = identity;
  }
}
function issue(raw: unknown, stored = false): Issue | undefined {
  if (typeof raw !== "string" || raw === "") return undefined;
  const text =
    stored && pythonRegex("^[1-9]").test(raw) && !raw.includes("/") ? "#" + raw : raw.trim();
  const match = ISSUE.exec(text);
  if (!match && pythonRegex(String.raw`[#/\\]|^https:-github\.com-`, "i").test(text))
    deferNow("issue reference needs Python");
  if (!match) return undefined;
  const ref = match[1] === undefined ? "" : forgeRepo(match[1]);
  const number = Number(match[2]);
  return ref !== undefined && number < 2 ** 31 ? { ref, number } : undefined;
}
function metadata(item: Candidate, row: Row): void {
  const severity = get(row, "severity");
  if (typeof severity === "string" && pythonRegex(String.raw`^P[0-3]\Z`).test(severity))
    item.severity = Math.max(item.severity, 4 - Number(severity[1]));
  const levels: unknown[] = [null, "low", "medium", "high"];
  item.effort = Math.max(item.effort, levels.indexOf(get(row, "effort")));
  item.risk = Math.max(item.risk, levels.indexOf(get(row, "risk")));
}
function rankedIssue(item: Candidate, now: number): RankedIssue {
  const { blocked, owners, repos, threads, decay, severity } = item;
  const fixed = ((decay * 8) % 2 === 1 ? Math.round(decay * 50) / 50 : decay).toFixed(2);
  const signals: [number, string][] = [
    [4 * blocked.size, `blocks ${blocked.size} item(s)/PR(s)`],
    [4 * owners.size, `${owners.size} owner interruption(s)`],
    [3 * decay, `${item.count} occurrence(s), decay ${fixed}`],
    [2 * severity, `P${4 - severity}`],
    [repos.size + threads.size, `${repos.size} repo(s), ${threads.size} thread(s)`],
  ];
  const score =
    (4 * (blocked.size + owners.size) + 2 * severity + repos.size + threads.size + 3 * decay) /
    ((item.effort || 2) * (item.risk || 1));
  const reasons = signals
    .filter(([n]) => n > 0)
    .sort(([a], [b]) => b - a)
    .slice(0, 3);
  const quiet = item.opened !== undefined && !item.recent && now - item.opened >= 7 * DAY;
  const { number } = item.issue;
  const line = `#${number}: ${item.stale ? "unverified, " : ""}${quiet ? "quiet, " : ""}${reasons.map(([, reason]) => reason).join(", ") || "no ranking signals"}`;
  const dispatchable = !item.stale && (!item.ready.length || item.ready.includes(true));
  return { number, score, line, dispatchable };
}
const freshClosure = (obs?: Observation): boolean => obs?.fresh === true && obs.state !== "open";
function updateObservation(item: Candidate, obs: Observation, plan: boolean): void {
  if (obs.state !== "open") deferNow("stale plan closure needs Python");
  item.stale = !plan && !obs.fresh && !item.ready.length;
  item.opened = obs.opened;
}
function recurrence(row: Row, event: string): boolean {
  const attribution = ATTRIBUTION.exec(event);
  const model = attribution?.groups?.model !== undefined;
  const ref = get(row, "ref");
  const linked = model && typeof ref === "string" && pythonRegex("#|^http", "i").test(ref.trim());
  if (attribution && (!model || truthy(get(row, "issue")) || linked))
    deferNow("ledger attribution event needs Python");
  const outcome = get(row, "outcome");
  const failed =
    typeof outcome === "string" && ["failed", "quota", "stall", "rework"].includes(outcome);
  const failure =
    event === "failure" || (event === "complete" && (failed || truthy(get(row, "failure_class"))));
  if (event === "complete" && !failure) deferNow("ledger attribution event needs Python");
  return failure || event === "friction";
}
class Evidence {
  readonly items = new Map<number, Candidate>();
  readonly missing = new Map<number, string>();
  readonly closed = new Set<number>();
  readonly skipped = new Map<number, string>();
  readonly input: RankingInput;
  readonly target: string | undefined;
  readonly forge: string | undefined;
  constructor(input: RankingInput) {
    this.input = input;
    this.target = this.repo(input.repo);
    this.forge = forgeRepo(input.repo);
  }
  repo(raw: unknown): string | undefined {
    return repository(this.input.aliases, raw);
  }
  relevant(ref: string, local: string | undefined): boolean {
    return (
      (this.repo(ref) ?? local) === this.target &&
      (this.forge === undefined || ref === "" || this.forge === ref)
    );
  }
  qualified(ref: string, number: number, plan: boolean): string {
    const found = ref !== "" ? ref : plan ? undefined : this.forge;
    const matches =
      found !== undefined && this.forge !== undefined
        ? []
        : [...this.input.observations.keys()].filter(
            (key) => key.endsWith(`#${number}`) && this.repo(key.split("#")[0]) === this.target,
          );
    if (matches.length > 1) deferNow("ambiguous forge observations need Python");
    return found ?? matches[0]?.split("#")[0] ?? "";
  }
  observe({ ref, number }: Issue, plan: boolean): Candidate | undefined {
    const qualified = this.qualified(ref, number, plan);
    const obs = this.input.observations.get(`${qualified}#${number}`);
    if (!obs) this.missing.set(number, qualified);
    else this.missing.delete(number);
    let item = this.items.get(number);
    const closed = this.closed.has(number) || freshClosure(obs);
    if (closed) this.items.delete(number);
    if (closed || (!item && !plan && obs?.state !== "open")) {
      if (!plan) this.skipped.set(number, closed || obs !== undefined ? "closed" : "unknown");
      return undefined;
    }
    if (!item) {
      item = new Candidate({ number, ref: qualified });
      this.items.set(number, item);
    }
    if (item.issue.ref !== qualified) deferNow("mixed forge identity needs Python");
    if (obs !== undefined) updateObservation(item, obs, plan);
    this.skipped.delete(number);
    return item;
  }
  plan(plan: Plan): void {
    const ref = plan.repo ?? "";
    const local = this.repo(ref);
    for (const row of plan.rows ?? []) {
      const parsed = issue(row.ref);
      if (!parsed || !this.relevant(parsed.ref || ref, local)) continue;
      if (plan.closed || row.group === "done") {
        if (this.items.has(parsed.number)) deferNow("mixed plan closure needs Python");
        this.closed.add(parsed.number);
        continue;
      }
      if (this.closed.has(parsed.number)) deferNow("mixed plan closure needs Python");
      const item = this.observe({ ...parsed, ref: parsed.ref || ref }, true);
      if (!item) continue;
      this.scorePlan(item, row, plan);
    }
  }
  scorePlan(item: Candidate, row: PlanRow, plan: Plan): void {
    for (const next of plan.rows ?? [])
      if (next.id !== row.id && next.group !== "done" && next.after.includes(row.id))
        item.blocked.add(`${plan.slug}/${next.id}`);
    if (item.blocked.size && [...this.input.observations.values()].some(freshClosure))
      deferNow("closed plan dependencies need Python");
    if (row.needs === true || row.group === "needs-owner")
      item.owners.add(`${plan.slug}/${row.id}`);
    item.repos.add(this.repo(plan.repo) ?? this.target ?? "");
    for (const thread of row.threads) item.threads.add(thread);
    item.ready.push(row.readiness === "ready");
  }
  ledger(row: Row): void {
    const event = get(row, "event");
    if (typeof event !== "string") return;
    if (!recurrence(row, event)) return;
    const at = timestamp(get(row, "ts"));
    if (at === undefined || at > this.input.now) return;
    if (["signature", "friction_signature", "unlinked"].some((key) => truthy(get(row, key))))
      deferNow("friction signature or unlink needs Python");
    const local = this.repo(get(row, "repo"));
    const direct = get(row, "issue");
    const ref = get(row, "ref");
    if (!truthy(direct) && (truthy(get(row, "category")) || truthy(ref)))
      deferNow("inferred ledger attribution needs Python");
    const parsed = issue(direct, true);
    if (!parsed || !this.relevant(parsed.ref, local)) return;
    const item = this.observe(parsed, false);
    if (!item) return;
    if (typeof ref === "string" && pythonRegex(String.raw`/|^https:-github\.com-`, "i").test(ref))
      deferNow("ledger context needs Python");
    metadata(item, row);
    if (local !== undefined) item.repos.add(local);
    const thread = get(row, "thread");
    if (typeof thread === "string" && thread) item.threads.add(thread);
    const age = (this.input.now - at) / DAY;
    item.count++;
    item.recent ||= age <= 7;
    item.decay += 2 ** (-age / 7);
  }
}
export function timestamp(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") deferNow("timestamp form needs Python");
  if (raw.includes(".") || raw.includes(",")) deferNow("fractional backlog timestamp needs Python");
  return seconds(raw);
}
/** Pure ranking over decoded local evidence. Throws a deferral when evidence needs the oracle. */
export function rankBacklog(input: RankingInput): BacklogRanking {
  const evidence = new Evidence(input);
  for (const plan of input.plans) evidence.plan(plan);
  for (const row of input.rows) evidence.ledger(row);
  const issues = [...evidence.items.values()]
    .map((item) => rankedIssue(item, input.now))
    .sort((a, b) => b.score - a.score || a.number - b.number);
  const skipped = [...evidence.skipped.values()];
  const closed = skipped.filter((state) => state === "closed").length;
  const unknown = skipped.length - closed;
  const descriptions = [
    closed && `${closed} closed`,
    unknown && `${unknown} without a forge observation`,
  ];
  const notes = skipped.length
    ? ["backlog: skipped " + descriptions.filter(Boolean).join(", ")]
    : [];
  if (unknown > 0 || [...evidence.items.values()].some((item) => item.stale)) notes.push(VERIFY);
  const missing: string[] = [],
    unidentified: string[] = [];
  for (const [number, ref] of [...evidence.missing].sort(([a], [b]) => a - b))
    (ref ? missing : unidentified).push(`${ref}#${number}`);
  return { issues, note: notes.join("; "), missing, unidentified };
}
