// The `quiet:` line of `orch_backlog_board.py` after a reconciliation: open issues the plans cite
// or the cache links by friction signature, in `Backlog.ranked` order.
import { validSignature } from "../../backlog/distinct.ts";
import { preference } from "../../core/assets.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { isList } from "../landing/forge/py-json.ts";
import type { PyObject } from "../landing/forge/py-json.ts";
import { createdMicros, lockedStamp } from "../plans/forge-cache.ts";
import { readCache } from "../plans/forge-file.ts";
import type { SignatureRead } from "../plans/forge-reconcile.ts";
import { forgeRefs, forgeRepo } from "../plans/plan-fields.ts";
import { rankingDone, type Plan, type Row } from "./board-plans.ts";
import * as rf from "./board-reconcile-flow.ts";

const PRIO = pythonRegex(String.raw`^p[0-3]\Z`, "i");
const NUMBER = pythonRegex(String.raw`^[1-9][0-9]{0,9}\Z`);
const SEVERITY = pythonRegex(String.raw`\bP[0-3]\b`, "i");
const COSTS = pythonRegex(String.raw`\b(effort|risk)\s*[:=]\s*(low|medium|high)\b`, "ig");
const LEVELS = new Map([
  ["low", 1],
  ["medium", 2],
  ["high", 3],
]);
const EFFORTS = new Map([
  ["s", 1],
  ["m", 2],
  ["l", 3],
]);

/** What `Item.finish` reads from plan rows; an issue linked only by signature has none of it. */
type Candidate = {
  repo: string;
  n: number;
  repos: Set<string>;
  threads: Set<string>;
  blocked: Set<string>;
  owners: Set<string>;
  severity: number;
  effort: number;
  risk: number;
};
type Candidates = Map<string, Candidate>;
/** `plan_blocks` and `plan_owner_blocks`: weight for a cited issue, never a candidate by itself. */
type Citations = Map<string, { blocked: Set<string>; owners: Set<string> }>;

function candidate(found: Candidates, repo: string, n: number): Candidate {
  const key = `${repo}#${n}`;
  const item = found.get(key) ?? {
    repo,
    n,
    repos: new Set<string>(),
    threads: new Set<string>(),
    blocked: new Set<string>(),
    owners: new Set<string>(),
    severity: 0,
    effort: 0,
    risk: 0,
  };
  found.set(key, item);
  return item;
}

const refsOf = (text: string, plan: Plan, batch: number): string[] => [
  ...forgeRefs(text, plan.repo ?? undefined, batch, true).refs,
];
const levelOf = (priority: string): number => 4 - Number(priority.slice(1));

function addNote(item: Candidate, note: string): void {
  const severity = SEVERITY.exec(note)?.[0];
  if (severity !== undefined) item.severity = Math.max(item.severity, levelOf(severity));
  const costs = new Map<string, number>();
  for (const found of note.matchAll(COSTS))
    costs.set((found[1] ?? "").toLowerCase(), LEVELS.get((found[2] ?? "").toLowerCase()) ?? 0);
  item.effort = Math.max(item.effort, costs.get("effort") ?? 0);
  item.risk = Math.max(item.risk, costs.get("risk") ?? 0);
}

/** `add_plan`: what each open row blocks, through `After` and through the refs its hold cites. */
function addPlan(
  found: Candidates,
  cited: Citations,
  plan: Plan,
  batch: number,
  lagging: ReadonlySet<string> | undefined,
): void {
  const rows = (plan.rows ?? []).filter((row) => !rankingDone(row, lagging));
  const dependents = new Map<string, string[]>();
  for (const row of rows) {
    const target = JSON.stringify([plan.slug, row.id]);
    for (const dep of row.after) dependents.set(dep, [...(dependents.get(dep) ?? []), target]);
  }
  for (const row of rows) {
    const own = refsOf(row.ref, plan, batch);
    addCitations(cited, plan, row, own, batch);
    const target = JSON.stringify([plan.slug, row.id]);
    for (const ref of own) {
      const [repo = "", n = ""] = ref.split("#");
      const item = candidate(found, repo, Number(n));
      item.repos.add(plan.repo ?? repo);
      for (const thread of row.threads) item.threads.add(thread);
      for (const dependent of dependents.get(row.id) ?? [])
        if (dependent !== target) item.blocked.add(dependent);
      if (row.needs === true || row.group === "needs-owner") item.owners.add(target);
      addNote(item, row.note ?? "");
    }
  }
}

function addCitations(
  cited: Citations,
  plan: Plan,
  row: Row,
  own: readonly string[],
  batch: number,
): void {
  const reason = plan.pauseReasons?.get(row.id);
  const sources = reason === undefined ? [] : [reason];
  if (row.readiness === "blocked") sources.push(row.state, row.note ?? "", row.decision ?? "");
  const target = JSON.stringify([plan.slug, row.id]);
  for (const source of sources)
    for (const ref of refsOf(source, plan, batch)) {
      if (own.includes(ref)) continue;
      const item = cited.get(ref) ?? { blocked: new Set<string>(), owners: new Set<string>() };
      item.blocked.add(target);
      if (row.needs === true || row.group === "needs-owner") item.owners.add(target);
      cited.set(ref, item);
    }
}

/** `_cached_states` and `_index_signatures`: the first open issue of each signature. */
function signatureLinks(cache: PyObject, now: number): [string, number][] {
  const linked = new Map<string, [string, number]>();
  for (const name of [...cache.keys()].sort()) {
    const repo = forgeRepo(name);
    if (repo === undefined) continue;
    rf.map(cache.get(name)).forEach((value, number) => {
      const entry = rf.map(value);
      const signatures = entry.get("signatures");
      const read = lockedStamp(entry);
      if (entry.get("state") !== "open" || !NUMBER.test(number) || !isList(signatures)) return;
      if (read === null || read > now) return;
      for (const signature of signatures)
        if (validSignature(signature) && !linked.has(signature))
          linked.set(signature, [repo, Number(number)]);
    });
  }
  return [...linked.values()];
}

/** Every date `quietLine` can read is one Python and the engine read alike, else defer. The
 * backlog and priority settings the ranking does not model defer too. */
export function admitQuietCandidates(
  assets: Parameters<typeof preference>[0] | undefined,
  _cache: PyObject,
  _signatures: SignatureRead | undefined,
  _views: readonly { plan: Plan; rows: readonly Row[] }[],
  _batch: number,
): void {
  if (assets !== undefined)
    for (const key of ["priority", "backlog.weights", "backlog.auto_signal_threshold"])
      if (preference(assets, key) !== undefined) rf.deferNow(`${key} needs Python`);
}

/** `Backlog.quiet`: an open observation, dated up to now, on an issue older than the window. */
function isQuiet(entry: PyObject, now: number, days: number): boolean {
  if (entry.get("state") !== "open") return false;
  const created = createdMicros(entry.get("created_at")),
    read = lockedStamp(entry);
  if (read === null || read > now || typeof created !== "number") return false;
  return (now - created) / rf.DAY_MICROS >= days;
}

/** `Item.finish` and `effective_priority` with the default weights and thresholds. */
function rank(item: Candidate, fields: PyObject): { level: string; score: number } {
  const raw = fields.get("priority");
  const filed = typeof raw === "string" && PRIO.test(raw) ? raw.toUpperCase() : "";
  const severity = Math.max(item.severity, filed === "" ? 0 : levelOf(filed));
  const estimate = fields.get("effort");
  const filedEffort = typeof estimate === "string" ? (EFFORTS.get(estimate) ?? 0) : 0;
  const effort = Math.max(item.effort, filedEffort) || 2;
  const skill = fields.get("reach") === "skill" ? 2 : 0;
  const reach = Math.max(item.repos.size, skill) + item.threads.size;
  const recurrence = fields.get("recurs") === "by-design" ? 2 : 0;
  const blocking = item.blocked.size + item.owners.size;
  const score =
    (3 * recurrence + 4 * blocking + 2 * severity + reach) / (effort * (item.risk || 1));
  const levelScore = (score * effort) / 2;
  const reached = levelScore >= 20 ? "P0" : levelScore >= 10 ? "P1" : levelScore >= 5 ? "P2" : "P3";
  if (filed === "") return { level: "P3", score };
  return { level: reached < filed ? reached : filed, score };
}

/** `_cached_states`: normalized `(repo, number)` entries in `sorted(cache.items())` order. */
function cachedEntries(cache: PyObject, now: number): Map<string, PyObject> {
  const entries = new Map<string, PyObject>();
  for (const name of [...cache.keys()].sort()) {
    const repo = forgeRepo(name);
    if (repo === undefined) continue;
    rf.map(cache.get(name)).forEach((value, number) => {
      const entry = rf.map(value);
      const state = entry.get("state");
      if ((state !== "open" && state !== "closed" && state !== "merged") || !NUMBER.test(number))
        return;
      const read = lockedStamp(entry);
      if (state === "open" && (read === null || read > now)) return;
      const key = `${repo}#${number}`;
      const prior = entries.get(key);
      if (
        state !== "open" &&
        prior !== undefined &&
        !entry.has("created_at") &&
        prior.has("created_at")
      ) {
        const merged = new Map(entry);
        const created = prior.get("created_at");
        if (created !== undefined) merged.set("created_at", created);
        entries.set(key, merged);
      } else entries.set(key, entry);
    });
  }
  return entries;
}

export function quietLine(
  file: string,
  views: readonly { plan: Plan; rows: readonly Row[] }[],
  all: readonly Plan[],
  opts: rf.ForgeOpts,
  now: number,
  target: string | undefined,
  lagIdsByPlan: ReadonlyMap<string, ReadonlySet<string>>,
): string | undefined {
  let cache: PyObject;
  try {
    cache = readCache(file);
  } catch {
    return undefined;
  }
  const found: Candidates = new Map();
  const cited: Citations = new Map();
  for (const view of views)
    addPlan(found, cited, view.plan, opts.batchSize, lagIdsByPlan.get(view.plan.slug));
  // A done row in any plan keeps a signature from reopening its issue.
  const closed = new Set<string>();
  for (const plan of all)
    if (plan.span)
      for (const row of plan.rows ?? [])
        if (plan.closed || rankingDone(row, lagIdsByPlan.get(plan.slug)))
          for (const ref of refsOf(row.ref, plan, opts.batchSize)) closed.add(ref);
  for (const [repo, n] of signatureLinks(cache, now))
    if (!closed.has(`${repo}#${n}`)) candidate(found, repo, n);
  found.forEach((item, key) => {
    for (const held of cited.get(key)?.blocked ?? []) item.blocked.add(held);
    for (const held of cited.get(key)?.owners ?? []) item.owners.add(held);
  });
  const hits: { repo: string; n: number; level: string; score: number }[] = [];
  const observed = cachedEntries(cache, now);
  for (const item of found.values()) {
    const entry = observed.get(`${item.repo}#${item.n}`);
    if (entry === undefined || (target !== undefined && item.repo !== target)) continue;
    if (!isQuiet(entry, now, opts.blockingDays)) continue;
    hits.push({
      repo: item.repo,
      n: item.n,
      ...rank(item, rf.map(entry.get("priority_fields"))),
    });
  }
  if (hits.length === 0) return undefined;
  const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  hits.sort(
    (a, b) => byCode(a.level, b.level) || b.score - a.score || a.n - b.n || byCode(a.repo, b.repo),
  );
  return `quiet: ${hits
    .slice(0, 3)
    .map((hit) => `${hit.repo}#${hit.n}`)
    .join(", ")}${hits.length > 3 ? ` (+${hits.length - 3} more)` : ""}`;
}
