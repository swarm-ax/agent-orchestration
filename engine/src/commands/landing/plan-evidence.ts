import {
  type Entry,
  type Row,
  isCommitSha,
  isTelemetry,
  reviewRowShape,
  runKey,
  reviewRow,
} from "../review/entry.ts";
import { projectCapHistory } from "../review/node-cap-step.ts";
import { Defer } from "../review/report-text.ts";
import { sortedCompactDigest } from "./forge/markers.ts";
import { aliasRepo, type Aliases } from "./identity.ts";
import { identity, nonDeciding, outsidePlan, unboundRound } from "./plan-identity.ts";
import type { LandingPolicy } from "./policy.ts";
import { authorRuns, receiptFor, scopeRows } from "./review-authors.ts";
import { deferredFields } from "./review-fields.ts";

const extra = new Set<unknown>([
  "complete",
  "self-review",
  "select",
  "select-floor",
  "select-receipt",
  "review-cap",
]);
export const evidenceEvent = (event: unknown): boolean => extra.has(event);

type Scope = { project: string; label: string; base: string; tip: string; position: number };
const sha = (v: unknown) => typeof v === "string" && isCommitSha(v);
function supportedRound(raw: Entry[1], row: Row, fresh: boolean, unbound: boolean): boolean {
  if (fresh ? typeof row.dirty !== "boolean" : row.dirty !== false) return false;
  if (!unbound && !reviewRowShape(row)) return false;
  return runKey(row.run_id) !== undefined && !deferredFields.some((k) => raw.has(k));
}
function checked(raw: Entry[1], fresh: boolean): Row {
  const row = reviewRow(raw);
  if (
    [
      "parent_digest",
      "parent_row_id",
      "amendment_of",
      "amends",
      "_adjudications",
      "ref_shadow",
    ].some((k) => raw.has(k))
  )
    throw new Defer("plan transfer unsupported evidence");
  const unbound = fresh && unboundRound(raw);
  if ((row.event === "implementation" || row.event === "review-round") && !unbound) {
    if (!sha(row.base) || !sha(row.head)) throw new Defer("plan transfer evidence range");
  }
  if (row.event === "review-round" && !supportedRound(raw, row, fresh, unbound))
    throw new Defer("plan transfer review round");
  if (
    row.event === "review-cap" &&
    (!["ask", "close-and-redesign"].includes(String(row.decision)) ||
      raw.has("cap_v1") ||
      (raw.has("base") && (!sha(row.base) || !sha(row.head))))
  )
    throw new Defer("plan transfer cap evidence");
  return row;
}

function relevant(raw: Entry[1], scope: Scope, target: string, aliases: Aliases) {
  if (outsidePlan(raw, target)) {
    if (
      raw.get("component") === "skill:agent-orchestration" &&
      !isTelemetry(raw.get("event")) &&
      raw.get("event") !== "friction"
    )
      throw new Defer("plan transfer component evidence");
    return false;
  }
  const id = identity(raw, target);
  if (id.kind === "unknown" || aliasRepo(raw.get("repo"), aliases) !== scope.project)
    throw new Defer("plan transfer evidence identity");
  if (id.kind === "forge") return true;
  if (id.label !== scope.label) throw new Defer("plan transfer other local history");
  return true;
}

export type ReadPlanAuthors = (policy: LandingPolicy) => {
  runs: ReadonlySet<string>;
  selections: ReturnType<typeof scopeRows>;
  authorFor: ReturnType<typeof receiptFor>;
};
type History = {
  binding: Omit<Scope, "position"> & { target: string; digest: string };
  reviews: readonly Entry[];
  cap: ReturnType<typeof projectCapHistory>;
  readAuthors: ReadPlanAuthors;
};
export function boundHistory(
  entries: readonly Entry[],
  scope: Scope,
  target: string,
  aliases: Aliases,
  maxRounds?: number,
): History {
  const reviews: Entry[] = [];
  const authors: Entry[] = [];
  const rounds: [number, Row][] = [];
  let digest: string | undefined;
  let reports = false;
  for (const [pos, raw] of entries) {
    if (maxRounds !== undefined && nonDeciding(raw)) {
      reports = true;
      continue;
    }
    if (!relevant(raw, scope, target, aliases)) continue;
    const row = checked(raw, maxRounds !== undefined);
    if (pos === scope.position) {
      const data = new Map(raw);
      data.delete("_ledger_order");
      digest = sortedCompactDigest(data);
    }
    if (row.event === "review-round" || row.event === "review-cap") {
      rounds.push([pos, row]);
      reviews.push([pos, raw]);
    } else {
      authors.push([pos, new Map(raw).set("ref", target)]);
    }
  }
  if (reports && rounds.length >= (maxRounds ?? 0))
    throw new Defer("plan transfer evidence identity");
  if (digest === undefined) throw new Defer("plan transfer missing scope");
  const binding = {
    project: scope.project,
    label: scope.label,
    base: scope.base,
    tip: scope.tip,
    digest,
    target,
  };
  return {
    binding,
    reviews,
    cap: projectCapHistory(rounds),
    readAuthors: (p) => {
      if (
        p.ref !== target ||
        p.repo !== scope.project ||
        !p.names.has(scope.project) ||
        p.legacyItem ||
        authors.some(([, raw]) => aliasRepo(raw.get("repo"), p.aliases) !== scope.project)
      )
        throw new Defer("plan transfer changed author scope");
      return {
        runs: authorRuns(p, () => authors)(target, true, false),
        selections: scopeRows(p, authors),
        authorFor: receiptFor(p, authors, () => undefined),
      };
    },
  };
}
export type PlanEvidence = History & {
  replay: (entries: readonly Entry[]) => PlanEvidence;
};
