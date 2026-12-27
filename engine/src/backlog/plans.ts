import { basename, join } from "node:path";

import { readBoardPlan, type Plan, type Row } from "../commands/board/board-plans.ts";
import { planFile, plansEntries } from "../commands/board/sandbox.ts";
import { decisionKeys } from "../commands/plans/plan-fields.ts";
import { deferNow } from "../commands/shared/result.ts";
import { isAbsent, planTarget, realPathOf } from "../commands/shared/sandbox.ts";
import { pythonRegex } from "../parity/regex.ts";
import { forgeMatches } from "../plan-catalog/pauses.ts";
import { absolute } from "./host-files.ts";
import { forgeRepo, type BacklogIdentity, type IssueKey } from "./identity.ts";

type PlanInput = { path: string; plan: Plan };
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

export class PlanReadError extends Error {}

export type PlanEvidence = {
  name: string | undefined;
  items: Candidate[];
  closed: Set<string>;
  blocks: Map<string, Set<string>>;
  owners: Map<string, Set<string>>;
};

const printable = pythonRegex(String.raw`^[\x20-\x7e]+\Z`);
const refText = pythonRegex(String.raw`^[\x09-\x0d\x20-\x7e]*\Z`);
const severity = pythonRegex(String.raw`\bP[0-3]\b`, "i");
const costs = pythonRegex(String.raw`\b(effort|risk)\s*[:=]\s*(low|medium|high)\b`, "ig");

export function planMetadata(note: string): Record<string, string> {
  const fields = { severity: severity.exec(note)?.[0].toUpperCase() ?? "" };
  for (const [, key = "", value = ""] of note.matchAll(costs))
    Object.assign(fields, { [key.toLowerCase()]: value.toLowerCase() });
  return fields;
}

function readPlan(full: string, spelling: string, named: boolean): PlanInput | undefined {
  try {
    const path = planTarget(full);
    if (path !== undefined) {
      if (!printable.test(path)) deferNow("plan path needs Python");
      const name = basename(named ? path : full);
      return {
        path,
        plan: readBoardPlan(path, name.endsWith(".md") ? name.slice(0, -3) : name, "backlog"),
      };
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" && !named) return undefined;
    if (code === "ERR_ENCODING_INVALID_ENCODED_DATA" || code === "EACCES" || code === "ENOENT")
      throw new PlanReadError(spelling);
    throw error;
  }
  if (named) throw new PlanReadError(spelling);
  return undefined;
}

function explicitPlan(cwd: string, folder: string, named: string): PlanInput | undefined {
  const direct = absolute(cwd, named);
  const path =
    named.includes("/") || !isAbsent(direct)
      ? direct
      : join(folder, named.endsWith(".md") ? named : named + ".md");
  const spelling = realPathOf(path);
  if (!printable.test(spelling)) deferNow("plan path needs Python");
  return readPlan(path, spelling, true);
}

function discover(cwd: string, dir: string, named: string | undefined) {
  const folder = absolute(cwd, dir);
  const extra = named === undefined ? undefined : explicitPlan(cwd, folder, named);
  const inventory = new Set(plansEntries(folder) ?? []);
  const plans = new Map<string, PlanInput>();
  for (const slug of [...inventory]
    .filter(planFile)
    .map((file) => file.slice(0, -3))
    .sort()) {
    const file = slug + ".md";
    if (!printable.test(file)) deferNow("plan name needs Python");
    const found = readPlan(join(folder, file), dir === "/" ? "/" + file : dir + "/" + file, false);
    if (found === undefined) continue;
    if (inventory.has(found.plan.slug + ".threads.json")) deferNow("plan snapshots need Python");
    plans.set(found.plan.slug, found);
  }
  if (extra !== undefined && plans.get(extra.plan.slug)?.path !== extra.path)
    plans.set(extra.plan.slug, extra);
  return { name: extra?.plan.slug, plans };
}

function references(
  text: string,
  fallback: string | null,
  identity: BacklogIdentity,
  batch: number,
) {
  if (!refText.test(text)) deferNow("plan forge reference needs Python");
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
  identity: BacklogIdentity,
  fallback: string | null,
  batch: number,
): void {
  const scope = plan.slug;
  const defaultRepo = plan.repo ?? fallback;
  const repo =
    identity.repository(defaultRepo) ?? (scope === evidence.name ? identity.target : null);
  const keyOf = ([qualified, number]: Ref): IssueKey => [
    identity.repository(qualified) ?? repo,
    number,
  ];
  const deps = new Map<string, Set<string>>();
  const pending: { row: Row; issues: Ref[] }[] = [];
  for (const row of plan.rows ?? []) {
    const { issues, all, complete } = references(row.ref, defaultRepo, identity, batch);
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
      references(source, defaultRepo, identity, batch).issues;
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
  defaults: { repo: string | null; customStates: boolean },
  batch: number,
): PlanEvidence | PlanReadError {
  let discovered: ReturnType<typeof discover>;
  try {
    discovered = discover(cwd, dir, named);
  } catch (error) {
    if (error instanceof PlanReadError) return error;
    throw error;
  }
  const { name, plans } = discovered;
  const evidence: PlanEvidence = {
    name,
    items: [],
    closed: new Set(),
    blocks: new Map(),
    owners: new Map(),
  };
  if (plans.size > 0) {
    if (defaults.customStates) deferNow("custom plan states need Python");
    const fallback = forgeRepo(defaults.repo);
    for (const { plan } of plans.values()) addPlan(evidence, plan, identity, fallback, batch);
  }
  return evidence;
}
