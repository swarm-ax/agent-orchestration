import type { Plan, Row } from "../commands/board/board-plans.ts";
import { decisionKeys } from "../commands/plans/plan-fields.ts";
import { deferNow } from "../commands/shared/result.ts";
import { printable, pyPlanPrintable } from "../host/text.ts";
import { pythonRegex } from "../parity/regex.ts";
import { forgeMatches } from "../plan-catalog/pauses.ts";
import type { StatePrefixes } from "../plan-catalog/states.ts";
import { forgeRepo, type BacklogIdentity, type IssueKey } from "./identity.ts";
import { discoverPlans, PlanReadError } from "./plan-files.ts";

export { PlanReadError };

type Locale = Readonly<Record<string, string | undefined>>;
type Ref = [qualified: string | null, number: number];
export type Candidate = {
  key: IssueKey;
  qualified: string | null;
  scope: string;
  repo: string | null;
  row: Row;
  blocks: ReadonlySet<string> | undefined;
  ready: boolean;
};

export type PlanEvidence = {
  name: string | undefined;
  items: Candidate[];
  closed: Set<string>;
  blocks: Map<string, Set<string>>;
  owners: Map<string, Set<string>>;
};
export type BacklogPlanRecords = ReadonlyMap<string, readonly [Plan, { readonly repo?: unknown }]>;

const refWhitespace = pythonRegex(String.raw`[\x09-\x0d]`, "g");
const severity = pythonRegex(String.raw`\bP[0-3]\b`, "i");
const costs = pythonRegex(String.raw`\b(effort|risk)\s*[:=]\s*(low|medium|high)\b`, "ig");

export function planMetadata(note: string): Record<string, string> {
  const fields = { severity: severity.exec(note)?.[0].toUpperCase() ?? "" };
  for (const [, key = "", value = ""] of note.matchAll(costs))
    Object.assign(fields, { [key.toLowerCase()]: value.toLowerCase() });
  return fields;
}

function references(
  text: string,
  fallback: string | null,
  identity: BacklogIdentity,
  batch: number,
  locale: Locale,
) {
  // Pause reasons are JSON strings, so they can contain characters escaped in the plan.
  if (!pyPlanPrintable(text.replace(refWhitespace, "")))
    deferNow("plan forge reference needs Python");
  printable(text, locale);
  const issues: Ref[] = [];
  const all: Ref[] = [];
  let complete = true;
  for (const { m } of forgeMatches(text).hits) {
    const [raw, url, named, first, last] = m;
    const qualified = url ?? named ?? fallback;
    const width = Number(last ?? first) - Number(first);
    if (width >= 1000 && width < batch) deferNow("plan forge range exceeds the read bound");
    const refs = decisionKeys(raw, qualified ?? "local/unknown", batch);
    if (refs.size === 0) complete = false;
    const foreign =
      identity.forgeTarget !== null &&
      qualified !== null &&
      qualified.toLowerCase() !== identity.forgeTarget &&
      identity.repository(qualified) === identity.target;
    for (const key of refs) {
      const at = key.lastIndexOf("#");
      const n = Number(key.slice(at + 1));
      const repo = key.slice(0, at);
      all.push([repo === "local/unknown" ? null : repo, n]);
      if (!foreign && (url === undefined || !raw.toLowerCase().includes("/pull/")))
        issues.push([qualified, n]);
    }
  }
  return { issues, all, complete };
}

function add(map: Map<string, Set<string>>, key: string, value: string): void {
  const values = map.get(key) ?? new Set<string>();
  values.add(value);
  map.set(key, values);
}

function addPlan(
  evidence: PlanEvidence,
  plan: Plan,
  scope: string,
  identity: BacklogIdentity,
  fallback: string | null,
  batch: number,
  locale: Locale,
  snapshotRepo?: unknown,
): void {
  const defaultRepo = plan.repo ?? fallback;
  const repo =
    identity.repository(defaultRepo ?? snapshotRepo) ??
    (scope === evidence.name ? identity.target : null);
  const keyOf = ([qualified, number]: Ref): IssueKey => [
    identity.repository(qualified) ?? repo,
    number,
  ];
  const deps = new Map<string, Set<string>>();
  const pending: { row: Row; issues: Ref[] }[] = [];
  for (const row of plan.rows ?? []) {
    const { issues, all, complete } = references(row.ref, defaultRepo, identity, batch, locale);
    if (plan.closed || row.group === "done") {
      for (const ref of issues) evidence.closed.add(JSON.stringify(keyOf(ref)));
      continue;
    }
    const closed = ([qualified, n]: Ref): boolean => {
      const [state, fresh] = identity.observation(qualified, [repo, n]);
      return fresh && (state === "closed" || state === "merged");
    };
    if (complete && all.length > 0 && all.every(closed)) continue;
    const target = JSON.stringify([scope, row.id]);
    for (const dep of row.after) add(deps, dep, target);
    const refsOf = (source: string): Ref[] =>
      references(source, defaultRepo, identity, batch, locale).issues;
    recordBlockers(evidence, row, plan.pauseReasons?.get(row.id), issues, refsOf, keyOf, target);
    pending.push({ row, issues });
  }
  for (const { row, issues } of pending)
    for (const ref of issues) {
      evidence.items.push({
        key: keyOf(ref),
        qualified: ref[0],
        scope,
        repo,
        row,
        blocks: deps.get(row.id),
        ready: row.readiness === "ready" && plan.pauseReasons?.has(row.id) !== true,
      });
    }
}

function recordBlockers(
  evidence: PlanEvidence,
  row: Row,
  reason: string | undefined,
  issues: Ref[],
  refsOf: (source: string) => Ref[],
  keyOf: (ref: Ref) => IssueKey,
  target: string,
): void {
  const sources = reason === undefined ? [] : [reason];
  if (row.readiness === "blocked") sources.push(row.state, row.note ?? "", row.decision ?? "");
  for (const ref of sources.flatMap(refsOf)) {
    if (issues.some(([repo, n]) => repo === ref[0] && n === ref[1])) continue;
    const key = JSON.stringify(keyOf(ref));
    add(evidence.blocks, key, target);
    if (row.group === "needs-owner") add(evidence.owners, key, target);
  }
}

export function loadPlanEvidence(
  cwd: string,
  dir: string,
  named: string | undefined,
  identity: BacklogIdentity,
  defaults: {
    repo: string | null;
    customStates: boolean;
    statePrefixes: StatePrefixes | undefined;
  },
  batch: number,
  locale: Locale,
): PlanEvidence | PlanReadError {
  if (defaults.customStates) deferNow("custom plan states need Python");
  let discovered: ReturnType<typeof discoverPlans>;
  try {
    discovered = discoverPlans(cwd, dir, named, locale, defaults.statePrefixes);
  } catch (error) {
    if (error instanceof PlanReadError) return error;
    throw error;
  }
  const { name, plans } = discovered;
  return projectPlanEvidence(
    new Map([...plans].map(([slug, { plan }]) => [slug, [plan, {}]])),
    identity,
    defaults.repo,
    batch,
    locale,
    name,
  );
}

export function projectPlanEvidence(
  records: BacklogPlanRecords,
  identity: BacklogIdentity,
  defaultRepo: string | null,
  batch: number,
  locale: Locale,
  name?: string,
): PlanEvidence {
  const evidence: PlanEvidence = {
    name,
    items: [],
    closed: new Set(),
    blocks: new Map(),
    owners: new Map(),
  };
  const fallback = forgeRepo(defaultRepo);
  records.forEach(([plan, snapshot], scope) => {
    if (plan.span) addPlan(evidence, plan, scope, identity, fallback, batch, locale, snapshot.repo);
  });
  return evidence;
}
