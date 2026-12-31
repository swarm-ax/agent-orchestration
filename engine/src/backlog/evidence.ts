import { issueFields, itemConfig, type backlogPreferences, type PriorityConfig } from "./config.ts";
import { distinctOccurrences, rowTruthy, validSignature, type DatedRow } from "./distinct.ts";
import {
  ageDays,
  countOccurrence,
  dispatchCost,
  Decay,
  Item,
  label,
  levels,
  metadata,
  seedPlanItem,
  type Review,
} from "./evidence-item.ts";
import { checkIntegerFields, filingKey, latestFilings } from "./filing.ts";
import type { decodeForgeCache } from "./forge-cache.ts";
import {
  BacklogIdentity,
  issueRef,
  storedIssue,
  UnsupportedBacklog,
  type IssueKey,
  type Row,
} from "./identity.ts";
import { datedBacklog } from "./ledger-source.ts";
import type { PlanEvidence } from "./plans.ts";
import { backlogMicros } from "./timestamp.ts";

type Entry = Parameters<typeof datedBacklog>[0][number];
type Options = {
  repo: string;
  aliases?: ReadonlyMap<string, string>;
  routes?: ReadonlyMap<string, string>;
  cache: ReturnType<typeof decodeForgeCache>;
  now: number;
  prefs: ReturnType<typeof backlogPreferences>;
  global: PriorityConfig;
  policy?: { repo: string | null; forge: string | null; config: PriorityConfig };
  closed?: readonly string[];
  plans?: PlanEvidence;
};
type At = [stamp: number, line: number];
type Context = [string | null, string];
type LedgerIdentity = NonNullable<ReturnType<BacklogIdentity["ledgerIdentity"]>>;
type Attribution = Pick<Evidence, "missing" | "excluded" | "signals"> & {
  items: Item[];
  /** `Backlog.match`: the issue a friction row at `line` belongs to, as a JSON key. */
  match: (row: Row, line: number) => string | undefined;
};

const id = (value: unknown): string => JSON.stringify(value);
const earlier = (a: At | Review, b: At | Review): boolean =>
  a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);

function first<K, V extends At | Review>(map: Map<K, V>, key: K, value: V): void {
  const previous = map.get(key);
  if (previous === undefined || earlier(value, previous)) map.set(key, value);
}

function bucket<K, V>(map: Map<K, V>, key: K, empty: V): V {
  const value = map.get(key) ?? empty;
  if (value === empty) map.set(key, value);
  return value;
}

function recurrence(row: Row): boolean {
  if (row.event === "friction" || row.event === "failure") return true;
  if (row.event !== "complete") return false;
  const failures = ["failed", "quota", "stall", "rework"];
  return rowTruthy(row.failure_class) || failures.includes(label(row.outcome));
}

class Evidence {
  readonly identity: BacklogIdentity;
  readonly items = new Map<string, Item>();
  readonly missing = new Map<string, [IssueKey, string | null]>();
  readonly excluded = new Map<string, [IssueKey, "closed" | "unknown"]>();
  readonly signals = new Map<string, Decay>();
  private readonly states = new Map<string, Options["cache"]["states"][number]>();
  private readonly closed = new Set<string>();
  private readonly linkedAt = new Map<string, At>();
  private readonly filingRefs = new Map<string, string>();
  private readonly filingLines = new Map<number, Set<string>>();
  private readonly signatures = new Map<string, string>();
  private readonly groups = new Map<string, Set<string>>();
  private readonly options: Options;

  constructor(options: Options) {
    this.options = options;
    const states = options.cache.states.map((s) => ({
      repo: s.repo,
      number: s.number,
      state: s.state,
      fresh: s.fresh,
    }));
    this.identity = new BacklogIdentity(options.repo, options.aliases ?? new Map(), states);
    for (const state of options.cache.states)
      this.states.set(id([state.repo, state.number]), state);
    this.addPlans(options.plans);
    for (const ref of options.closed ?? []) {
      const key = id(this.identity.key(storedIssue(ref), this.identity.target, true));
      this.closed.add(key);
      this.items.delete(key);
    }
  }

  private addPlans(plans: PlanEvidence | undefined): void {
    for (const key of plans?.closed ?? []) this.closed.add(key);
    for (const seed of plans?.items ?? []) {
      const { key, qualified } = seed;
      if (key[0] === null) continue;
      const [state, fresh] = this.identity.observation(qualified?.toLowerCase() ?? null, key);
      const closed = state === "closed" || state === "merged";
      if (closed && fresh) continue;
      const item = bucket(this.items, id(key), new Item(key, ""));
      if (closed) item.staleState = state;
      this.observe(item, qualified ?? this.identity.observedRepo(key), state);
      seedPlanItem(item, seed);
    }
  }

  private count(decay: Decay, stamp: number, row: Row): void {
    const { halfLifeDays, blockingWindowDays } = this.options.prefs;
    if (decay.lastSeen === null || stamp > decay.lastSeen) decay.lastSeenSource = label(row.ts);
    countOccurrence(
      decay,
      stamp,
      ageDays(this.options.now, stamp),
      halfLifeDays,
      blockingWindowDays,
    );
  }

  private observe(item: Item, qualified: string | null, state: string | null): void {
    if (state === null) this.missing.set(id(item.ref), [item.ref, qualified]);
    else this.missing.delete(id(item.ref));
    if (qualified === null) return;
    const { policy, global } = this.options;
    const cached = this.states.get(id([qualified, item.ref[1]]));
    item.qualified = qualified;
    item.opened = cached?.opened ?? null;
    const config =
      policy === undefined
        ? global
        : itemConfig(item.ref[0], qualified, policy.repo, policy.forge, policy.config, global);
    item.config = config;
    if (!config.enabled) return;
    const fields = issueFields(
      Object.entries(cached?.priorityFields ?? {})
        .filter(([, value]) => typeof value === "string")
        .map(([key, value]) => key + ": " + label(value))
        .join("\n"),
    );
    const filed = fields.get("priority")?.toUpperCase() ?? "";
    if (filed !== "") item.filedPriority = filed;
    item.issueReach = fields.get("reach") ?? config.defaultReach;
    item.skillReach = item.issueReach === "skill" ? config.skillReach : 0;
    item.byDesign = fields.get("recurs") === "by-design";
    const size = ["", "s", "m", "l"].indexOf(fields.get("effort") ?? "");
    metadata(item, { severity: filed, effort: levels[size] });
  }

  private ledgerItem({ key, forge, observation }: LedgerIdentity, row: Row): void {
    const [state, fresh] = observation;
    const handle = id(key);
    const closed = state === "closed" || state === "merged";
    if (state === null) this.missing.set(handle, [key, forge]);
    if (closed && fresh) {
      this.items.delete(handle);
      this.closed.add(handle);
    }
    let item = this.items.get(handle);
    if (item === undefined) {
      if (key[0] === null || key[0] === "") return;
      if (this.closed.has(handle) || state !== "open") {
        this.excluded.set(handle, [key, this.closed.has(handle) || closed ? "closed" : "unknown"]);
        return;
      }
      item = new Item(key, fresh ? "" : state);
      this.items.set(handle, item);
    } else if (closed) item.staleState = state;
    else if (fresh && item.staleState === "open") item.staleState = "";

    this.excluded.delete(handle);
    const qualified = forge ?? this.identity.observedRepo(key);
    this.observe(item, qualified, state);
    metadata(item, row);
  }

  indexLinks(rows: readonly DatedRow[]): void {
    const latest = latestFilings(rows, (dated) => dated[1]);
    for (const [line, row, stamp] of rows) {
      if (row.event === "filing") {
        const filing = filingKey(row);
        if (filing === undefined || latest.get(filing)?.[0] !== line || rowTruthy(row.released))
          continue;
      } else if (!recurrence(row) && row.event !== "retro-upstream") continue;
      const identity = this.identity.ledgerIdentity(row.issue, row.repo);
      if (identity === null) continue;
      const key = id(identity.key);
      this.ledgerItem(identity, row);
      first(this.linkedAt, key, [stamp, line]);
      if (row.event !== "filing") continue;
      this.filingRefs.set(id([this.identity.repository(row.repo), row.ref]), key);
      const lines: readonly unknown[] = Array.isArray(row.rows) ? row.rows : [];
      for (const filingLine of lines)
        if (typeof filingLine === "number" && Number.isSafeInteger(filingLine))
          bucket(this.filingLines, filingLine, new Set()).add(key);
    }
  }

  indexSignatures(rows: readonly DatedRow[]): void {
    const { activeSignatures, closedSignatures } = this.options.cache;
    for (const [signature, [repo, n]] of Array.from(activeSignatures)) {
      const issue = repo + "#" + n;
      const identity = this.identity.ledgerIdentity(issue, null);
      if (identity === null)
        throw new UnsupportedBacklog("open signature with unsupported issue number");
      const key = id(identity.key);
      if (this.closed.has(key)) continue;
      this.ledgerItem(identity, { issue });
      const item = this.items.get(key);
      if (item === undefined) continue;
      item.signatures.add(signature);
      this.signatures.set(signature, key);
    }
    for (const [, row, stamp] of rows) {
      const sig = row.signature;
      if (row.event !== "friction" || !validSignature(sig) || this.signatures.has(sig)) continue;
      if (rowTruthy(row.issue) || rowTruthy(row.unlinked)) continue;
      const closed = closedSignatures.get(sig);
      if (closed !== undefined && stamp <= closed[0]) continue;
      const ref = closed?.[1];
      const closedRef = ref === undefined ? "" : `https://github.com/${ref[0]}/issues/${ref[1]}`;
      this.count(bucket(this.signals, sig, new Decay(closedRef)), stamp, row);
    }
  }

  private group(row: Row): string | undefined {
    const category = row.category;
    const component = rowTruthy(row.component) ? row.component : "project";
    if (typeof category !== "string" || typeof component !== "string") return undefined;
    if (category === "unknown" || category === "other") return undefined;
    const route = this.options.routes?.get(label(row.component));
    const repo =
      route !== undefined && route !== "" && typeof row.component === "string" ? route : row.repo;
    return id([this.identity.repository(repo), category, component]);
  }

  private live(key: string): string | undefined {
    return this.items.has(key) ? key : undefined;
  }

  match(row: Row, line: number, stamp?: number): string | undefined {
    if (typeof row.friction_signature === "string" && this.signatures.has(row.friction_signature))
      return undefined;
    const repo = this.identity.repository(row.repo);
    if (rowTruthy(row.issue))
      return this.live(id(this.identity.key(storedIssue(row.issue), repo, true)));
    const ref = label(row.ref);
    const scoped = this.filingLines.get(line);
    if ((scoped?.size ?? 0) > 1) return undefined;
    const linked = scoped?.values().next().value ?? this.filingRefs.get(id([repo, ref]));
    if (linked !== undefined) return this.live(linked);
    if (rowTruthy(row.unlinked)) return undefined;
    if (typeof row.signature === "string") return this.signatures.get(row.signature);
    const key = this.live(id(this.identity.key(ref, repo, true)));
    if (key !== undefined || stamp === undefined) return key;
    const group = this.group(row);
    if (group === undefined) return undefined;
    let eligible: string | undefined;
    for (const candidate of this.groups.get(group) ?? new Set<string>()) {
      const at = this.linkedAt.get(candidate);
      if (at === undefined || !earlier(at, [stamp, line])) continue;
      if (eligible !== undefined) return undefined;
      eligible = candidate;
    }
    return eligible;
  }

  indexGroups(rows: readonly DatedRow[]): void {
    for (const [line, row, stamp] of rows) {
      if (!recurrence(row)) continue;
      const key = this.match(row, line);
      if (key === undefined) continue;
      const raw = rowTruthy(row.issue) ? storedIssue(row.issue) : row.ref;
      const direct = this.identity.key(raw, this.identity.repository(row.repo), true);
      if (id(direct) === key) first(this.linkedAt, key, [stamp, line]);
      const group = this.group(row);
      if (group !== undefined) bucket(this.groups, group, new Set()).add(key);
    }
  }

  private closedContext(context: Context | null): boolean {
    if (context === null) return true;
    const parsed = issueRef(context[1]);
    if (parsed === null) return false;
    const key: IssueKey = [context[0], parsed[1]];
    const [state] = this.identity.observation(null, key);
    return this.closed.has(id(key)) || state === "closed" || state === "merged";
  }

  private matchOccurrences(rows: readonly DatedRow[]) {
    const matched = new Map<number, string>();
    const attributed = new Map<string, Map<string, At>>();
    for (const [line, row, stamp] of rows) {
      if (!recurrence(row)) continue;
      const key = this.match(row, line, stamp);
      if (key === undefined) continue;
      matched.set(line, key);
      const context = this.identity.context(row);
      if (context !== null)
        first(bucket(attributed, id(context), new Map<string, At>()), key, [stamp, line]);
    }
    return { matched, attributed };
  }

  attributeRows(rows: readonly DatedRow[]): void {
    const { matched, attributed } = this.matchOccurrences(rows);
    const pending = new Map<string, [Item, Context | null]>();
    for (const dated of rows) {
      const [line, row, stamp] = dated;
      const context = this.identity.context(row);
      const causes = attributed.get(id(context));
      const gate = row.event === "gate" ? label(row.gate) : "";
      const landing = gate === "land-check" || gate.startsWith("land-check-");
      const gateKey = id([gate, context]);
      if (landing && label(row.reason).startsWith("resolved-")) {
        pending.delete(gateKey);
        continue;
      }
      const direct = recurrence(row) ? matched.get(line) : this.match(row, line);
      const inferred = landing || row.event === "review-round" || row.event === "escalate";
      const soleCause = inferred && causes?.size === 1 && !rowTruthy(row.issue);
      const key = direct ?? (soleCause ? causes.keys().next().value : undefined);
      if (key === undefined) continue;
      const item = this.items.get(key);
      if (!item) throw new UnsupportedBacklog("inactive signature issue");
      this.applyRow(item, dated, context, causes?.get(key));
      if (landing) pending.set(gateKey, [item, context]);
      dispatchCost(item, row, ageDays(this.options.now, stamp), id(context));
    }
    for (const [item, context] of pending.values())
      if (!this.closedContext(context)) item.blockedContexts.add(id(context));
  }

  private applyRow(item: Item, dated: DatedRow, context: Context | null, cause?: At): void {
    const [line, row, stamp] = dated;
    const recurring = recurrence(row);
    if (recurring || row.event === "select") metadata(item, row, row.event === "friction");
    const repo = context === null ? this.identity.repository(row.repo) : context[0];
    const thread = label(row.thread);
    if (repo !== null && repo !== "") item.seenRepos.add(repo);
    if (thread !== "") item.seenThreads.add(thread);
    if (recurring) this.count(item, stamp, row);
    const recent = ageDays(this.options.now, stamp) <= this.options.prefs.blockingWindowDays;
    const later = cause !== undefined && earlier(cause, [stamp, line]);
    if (row.event === "review-round" && context !== null) {
      const runs = bucket(item.contexts, id(context), new Map<string | number, Review>());
      const full = !rowTruthy(row.delta_from);
      first(runs, label(row.run_id) || line, [stamp, line, recent && later, full]);
    }
    const escalation = row.event === "escalate" && recent && (cause === undefined || later);
    if (escalation) item.escalation++;
  }
}

/** Throws UnsupportedBacklog before returning any evidence the ranker could consume. */
export function attributeBacklog(
  source: readonly Entry[] | (() => readonly Entry[]),
  options: Options,
): Attribution {
  const model = new Evidence(options);
  const entries = typeof source === "function" ? source() : source;
  checkIntegerFields(entries);
  const dated = datedBacklog(entries, options.now);
  const rows = distinctOccurrences(dated, model.identity, options.prefs.signalDedupHours);
  model.indexLinks(rows);
  model.indexSignatures(rows);
  if (model.items.size !== 0) {
    model.indexGroups(rows);
    model.attributeRows(rows);
  }
  const { missing, excluded, signals } = model;
  const { plans } = options;
  const items = [...model.items].map(([key, item]) =>
    item.collectCounts(plans?.blocks.get(key), plans?.owners.get(key)),
  );
  const match = (row: Row, line: number): string | undefined =>
    model.match(row, line, backlogMicros(row.ts) ?? undefined);
  return { items, missing, excluded, signals, match };
}
