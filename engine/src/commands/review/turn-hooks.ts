// #617 P4b + NP-1c-2: `_review_author_runs`, `_implementation_receipts`, `validate_review_evidence`.
import { aliasRepo, type Aliases } from "../landing/identity.ts";
import { entryRole, ledgerRefKey } from "./ledger-fields.ts";
import { reviewEntries } from "./ledger-read.ts";
import { attachManifest } from "./manifest.ts";
import {
  checkResolutions,
  Defer,
  reviewOutcome,
  runKey,
  truthy,
  validateRangeEvidence,
  type RangeEvidenceContext,
  type Retry,
  type ReviewOptions,
  type Row,
} from "./range-evidence.ts";
import type { TailHooks } from "./record-review.ts";
import type { ReaderShadowMatch } from "./ref-rows.ts";
import { reviewRow } from "./row-types.ts";
import { pyEquals } from "./values.ts";

export type AuthorRunsOptions = {
  strict?: boolean;
  roles?: readonly string[];
  key?: (ref: unknown) => string | null;
  shadowMatch?: ReaderShadowMatch;
};
export type EvidenceInput = {
  effective: Row;
  n: number;
  rows: readonly Row[];
  explicit: readonly string[];
  options: ReviewOptions;
  retry: Retry;
  context?: RangeEvidenceContext;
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
    const name = aliasRepo(repo, aliases);
    const hit = name !== null && names.has(name) && key(rf) === rk;
    if (!ok || !shadowMatch({ event: ev, repo, ref: rf, role }, hit, "author")) continue;
    for (const id of [runKey(r.get("run_id")), runKey(r.get("worker_run"))])
      if (id !== undefined) runs.add(id);
  }
  return runs;
}

/** `_implementation_receipts` (orch_scope.py) for range-diff author lookup. */
export function implementationReceipts(
  path: string,
  repo: string,
  ref: unknown,
  aliases: Aliases,
): (base: string, head: string) => Row {
  const byRange = new Map<string, Row[]>();
  for (const [, raw] of reviewEntries(path, { events: ["implementation"], strict: true })) {
    const row = reviewRow(raw);
    if (aliasRepo(row.repo, aliases) !== repo || row.ref !== ref) continue;
    if (typeof row.base !== "string" || typeof row.head !== "string") continue;
    const key = `${row.base}\0${row.head}`;
    const list = byRange.get(key) ?? [];
    list.push(row);
    byRange.set(key, list);
  }
  const stripMeta = (r: Row): Row => {
    const { ref_identity: _i, ref_shadow: _s, ...rest } = r;
    return rest;
  };
  return (base: string, head: string): Row => {
    const matched = byRange.get(`${base}\0${head}`) ?? [];
    if (matched.length > 1) {
      const first = stripMeta(matched[0] ?? {});
      if (matched.some((r) => !pyEquals(stripMeta(r), first)))
        throw new Error("reconcile conflicting scope author receipts for the current range");
    }
    return matched[0] ?? {};
  };
}

export function validateReviewEvidence(i: EvidenceInput): string | undefined {
  if (i.context !== undefined) return validateRangeEvidence(i.context, i);
  const { effective: e, n, rows, explicit, options, retry } = i;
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

export function deferUnsupportedRound(a: Row): void {
  if (truthy(a.adjudicate)) defer("--adjudicate is not ported");
  if (a.merge_from !== undefined && a.merge_from !== null) defer("--merge-from is not ported");
}

export const nodeTailHooks = (i: {
  adjudicate: boolean;
  validateEvidence: TailHooks["evidence"];
  repoDir?: string;
  env?: Readonly<Record<string, string | undefined>>;
  ci?: TailHooks["ci"];
}): TailHooks => ({
  adjudications: () => (i.adjudicate ? defer("--adjudicate is not ported") : []),
  evidence: i.validateEvidence,
  manifest: (effective) =>
    i.repoDir === undefined ? {} : attachManifest(i.repoDir, effective, i.env),
  ci: i.ci ?? (() => defer("review CI read is not ported")),
});
