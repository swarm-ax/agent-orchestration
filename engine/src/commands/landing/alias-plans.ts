import { planSha, sameRequest } from "../review/plan-overlap.ts";
import { Defer } from "../review/report-text.ts";
import { aliasRepo, pyTruthy } from "../review/round-adapters.ts";
import type { AliasRequest, Subject } from "./alias-request.ts";
import { named, optStr } from "./command.ts";
import { identity } from "./plan-identity.ts";
import { planRefusal, type Local, type PlanContext, type Range } from "./plan-overlap.ts";
import { unknownPlan } from "./plan-ref.ts";

type PlanEdge = {
  readonly subject: Subject;
  readonly action: string | null;
};

const tied = {
  relation: "unresolved" as const,
  component: "plan_ref_switch",
  reason: "label_conflict",
};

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
  const missing = label === undefined ? null : unknownPlan(label, given);
  if (!named(a, "plan_ref") && !local.some(([, r]) => r.get("event") === "implementation"))
    return { subject, action: missing };
  const rawHead = a["head"] ?? git(["rev-parse", "--verify", "HEAD^{commit}"]).text;
  const [base, head] = [planSha(a["base"]), planSha(rawHead)];
  if (base === undefined || head === undefined || base === head)
    return { subject, action: missing };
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
    const hold = planRefusal({ ...a, base, head }, subject.project ?? "", local, ctx);
    action = typeof hold === "string" ? hold : null;
  } catch (error) {
    if (error instanceof Defer) return undefined;
    throw error;
  }
  const held = action !== null || plans.length > 1 ? holdPlans(subject, plans, target) : subject;
  return { subject: held, action };
}
