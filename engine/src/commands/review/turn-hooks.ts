// #617 P4b: `_review_author_runs`, `validate_review_evidence`, adjudication wiring, and defer guards.
import { aliasRepo, type Aliases } from "../landing/identity.ts";
import { adjudicationTail, type VerdictReconciler } from "./adjudicate.ts";
import { entryRole, ledgerRefKey } from "./ledger-fields.ts";
import { attachManifest } from "./manifest.ts";
import {
  reviewEntries,
  reviewOutcome,
  validateMergeEvidence,
  type MergeEvidenceContext,
  type ReviewOptions,
} from "./merge-evidence.ts";
import { truthy, type Row } from "./projection.ts";
import { validateRangeEvidence, type RangeEvidenceContext } from "./range-evidence.ts";
import type { TailHooks } from "./record-review.ts";
import { Defer } from "./report-text.ts";
import { checkResolutions, runKey, type Retry } from "./resolutions.ts";

export type AuthorRunsOptions = {
  strict?: boolean;
  roles?: readonly string[];
  key?: (ref: unknown) => string | null;
  shadowMatch?: (row: Row, admitted: boolean, reader: string) => boolean;
};
export type EvidenceInput = {
  effective: Row;
  n: number;
  rows: readonly Row[];
  explicit: readonly string[];
  options: ReviewOptions;
  retry: Retry;
  context?: RangeEvidenceContext;
  merge?: MergeEvidenceContext | undefined;
};
export type NodeTailInput = {
  adjudicate: boolean;
  adjudicateValues?: readonly unknown[] | undefined;
  options?: Row | undefined;
  retry?: Retry | undefined;
  ledgerPath?: string | undefined;
  reconcile?: VerdictReconciler | undefined;
  validateEvidence: TailHooks["evidence"];
  repoDir?: string | undefined;
  env?: Readonly<Record<string, string | undefined>> | undefined;
  ci?: TailHooks["ci"];
};
const defer = (msg: string): never => {
  throw new Defer(msg);
};

export function reviewAuthorRuns(
  path: string,
  ref: unknown,
  names: ReadonlySet<string>,
  aliases: Aliases,
  o: AuthorRunsOptions = {},
): Set<string> {
  const {
    strict = false,
    roles = ["implementer"],
    key = ledgerRefKey,
    shadowMatch = (_r, ok) => ok,
  } = o;
  const [rk, runs] = [key(ref), new Set<string>()];
  for (const [, r] of reviewEntries(path, {
    events: ["self-review", "complete", "select"],
    strict,
  })) {
    const [ev, role, repo, rf] = [
      r.get("event"),
      r.get("role") ?? null,
      r.get("repo") ?? null,
      r.get("ref") ?? null,
    ];
    const ok =
      (roles.includes("implementer") && ev === "self-review") ||
      ((ev === "complete" || ev === "select") && roles.includes(String(entryRole({ role }))));
    const ids = [runKey(r.get("run_id")), runKey(r.get("worker_run"))].filter(
      (id): id is string => id !== undefined,
    );
    const name = aliasRepo(repo, aliases);
    const hit = name !== null && names.has(name) && key(rf) === rk;
    if (!ok || ids.length === 0 || !shadowMatch(r as unknown as Row, hit, "author")) continue;
    for (const id of ids) runs.add(id);
  }
  return runs;
}

export function validateReviewEvidence(i: EvidenceInput): string | undefined {
  const { effective: e, n, rows, explicit, options, retry } = i;
  if (e.scope === "merge-resolution" && i.merge !== undefined)
    return validateMergeEvidence(e, n, rows, explicit, options, retry, i.merge);
  if (i.context !== undefined) return validateRangeEvidence(i.context, i);
  if (["scope", "old_base", "old_head"].some((k) => Object.hasOwn(e, k)))
    defer("range-diff evidence verification is not ported");
  if (!explicit.length) return undefined;
  if (rows.slice(0, n - 1).some((r) => r.scope === "merge-resolution"))
    defer("merge-resolution resolution history is not ported");
  const c = checkResolutions(e, n, options, explicit, rows, retry);
  if (c.kind === "invalid") return c.message;
  const blocks = c.resolutions.some(
    ([rn, p]) => !["clean", "nonblocking"].includes(reviewOutcome(p, rn, options)),
  );
  if (truthy(e.delta_from) && blocks) defer("delta resolution verification requires git checks");
  if (c.resolutions.some(([, p]) => p.base !== e.base || p.head !== e.head))
    defer("cross-range resolution verification requires git checks");
  return undefined;
}

export const nodeTailHooks = (i: NodeTailInput): TailHooks => ({
  ...adjudicationTail(i),
  evidence: i.validateEvidence,
  manifest: (effective) =>
    i.repoDir === undefined ? {} : attachManifest(i.repoDir, effective, i.env),
  ci: i.ci ?? (() => defer("review CI read is not ported")),
});
