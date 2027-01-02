import { planSha } from "../review/plan-overlap.ts";
import { Defer } from "../review/report-text.ts";
import { aliasRepo, pythonRegex, pyTruthy, type Aliases } from "../review/round-adapters.ts";
import { canonProj } from "../review/round-scope.ts";
import type { AliasRequest, Subject } from "./alias-request.ts";
import { named, optStr } from "./command.ts";
import { identity } from "./plan-identity.ts";
import { planRefusal, type Local, type PlanContext, type Range } from "./plan-overlap.ts";
import { unknownPlan } from "./plan-ref.ts";

type SourceRow = Subject["request"];

type PlanEdge = {
  readonly subject: Subject;
  readonly action: string | null;
};

const PORT = pythonRegex(String.raw`:443\Z`);
const SHORT = pythonRegex(String.raw`^(?:pr[-_ #]+|#)?[0-9]+\Z`, "i");
const tied = {
  relation: "unresolved" as const,
  component: "plan_ref_switch",
  reason: "label_conflict",
};

function proven({ derivation: d }: SourceRow): readonly string[] | undefined {
  if (!d.authority.ok || !d.path.ok || !d.item.ok) return undefined;
  if (![d.authority, d.path].every((f) => ["fetch", "live"].includes(f.source.shape)))
    return undefined;
  const host = d.authority.value.toLowerCase().replace(PORT, "");
  const path = host === "github.com" ? d.path.value.toLowerCase() : d.path.value;
  return [host, path, d.item.value];
}

const isIssue = ({ derivation: d }: SourceRow) =>
  (d.route.ok && d.route.value.toLowerCase() === "issues") ||
  (d.kind.ok && d.kind.value === "issue");

const spellings = (row: SourceRow) =>
  row.keys.filter((key) => key.startsWith("spelling:") && !SHORT.test(key.slice(9)));

/** `_plan_same_forge_request`: proven endpoints, or matching non-short spellings when neither is proven. */
function sameRequest(request: SourceRow, entry: SourceRow, aliases: Aliases): boolean {
  const [r, e] = [request.derivation, entry.derivation];
  if (!r.project.ok || !e.project.ok) return false;
  if (canonProj(r.project.value, aliases) !== canonProj(e.project.value, aliases)) return false;
  const [mine, theirs] = [proven(request), proven(entry)];
  if (mine !== undefined && theirs !== undefined) {
    if (mine.some((part, at) => part !== theirs[at])) return false;
    return mine[0] === "github.com" || (!isIssue(request) && !isIssue(entry));
  }
  if (mine !== undefined || theirs !== undefined) return false;
  if (!r.item.ok || !e.item.ok || r.item.value !== e.item.value) return false;
  const known = spellings(entry);
  return spellings(request).some((key) => known.includes(key));
}

/** Implementations already recorded for this forge request. */
function ownWork({ request, aliases, rows }: Subject): Range[] {
  return rows.flatMap(({ row, source, project, position }) => {
    if (project === undefined || row.get("event") !== "implementation") return [];
    const [base, head] = [planSha(row.get("base")), planSha(row.get("head"))];
    if (base === undefined || head === undefined || !sameRequest(request, source, aliases))
      return [];
    return [{ project, position, base, head }];
  });
}

/** Holds the rows of every overlapping local plan so spend and conflict accounting sees them. */
function holdPlans(subject: Subject, plans: readonly Local[], target: string): Subject {
  const rows = subject.rows.map((r) => {
    const [id, base] = [identity(r.row, target, true), r.row.get("base")];
    if (id.kind !== "local") return r;
    const every = r.row.get("event") === "review-cap" && !pyTruthy(base);
    const own = plans.filter((p) => p.label === id.label && p.project === r.project);
    return own.some((p) => every || p.base === base) ? { ...r, ...tied } : r;
  });
  return { ...subject, rows };
}

/** What the reviewed local plans say about the request. `undefined` keeps main's answer. */
export function planEdge(request: AliasRequest, subject: Subject): PlanEdge | undefined {
  const { a, given, raw, source, entries, git, aliases, repoDir, ledger, catalog } = request;
  const target = optStr(a, "target") ?? "";
  const local = entries.filter(
    ([, row]) =>
      (row.get("event") === "implementation" || row.get("event") === "review-round") &&
      identity(row, target, true).kind === "local" &&
      aliasRepo(row.get("repo"), aliases) !== null &&
      planSha(row.get("base")) !== undefined &&
      planSha(row.get("head")) !== undefined,
  );
  const label = optStr(a, "plan_ref");
  if (!named(a, "plan_ref") && !local.some(([, r]) => r.get("event") === "implementation"))
    return { subject, action: label === undefined ? null : unknownPlan(label, given) };
  const plans: Local[] = [];
  const ctx: PlanContext = {
    git,
    aliases,
    repoDir,
    ledger,
    catalog,
    links: source === "live" ? request.links : [],
    ownWork: ownWork(subject),
    plans,
    request: { given, raw, live: source === "live" && target !== "" },
    anyNamespace: true,
  };
  let action: string | null = null;
  try {
    const hold = planRefusal(a, subject.project ?? "", local, ctx);
    action = typeof hold === "string" ? hold : null;
  } catch (error) {
    if (!(error instanceof Defer)) throw error;
  }
  const held = action !== null || plans.length > 1 ? holdPlans(subject, plans, target) : subject;
  return { subject: held, action };
}
