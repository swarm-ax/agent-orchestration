// #617 P4b: `_review_author_runs`, `validate_review_evidence`, and silent defer guards before any
// write or output (`--adjudicate`, `--merge-from`, dirty first-round manifest).
import { aliasRepo, type Aliases } from "../landing/identity.ts";
import { entryRole, ledgerRefKey } from "./ledger-fields.ts";
import { reviewEntries } from "./ledger-read.ts";
import { reviewOutcome, type ReviewOptions } from "./outcome.ts";
import { truthy, type Row } from "./projection.ts";
import type { TailHooks } from "./record-review.ts";
import type { ReaderShadowMatch } from "./ref-rows.ts";
import { Defer } from "./report-text.ts";
import { checkResolutions, runKey, type Retry } from "./resolutions.ts";

export type AuthorRunsOptions = {
  readonly strict?: boolean;
  readonly roles?: readonly string[];
  readonly key?: (ref: unknown) => string | null;
  readonly shadowMatch?: ReaderShadowMatch;
};
export type EvidenceInput = {
  readonly effective: Row;
  readonly n: number;
  readonly rows: readonly Row[];
  readonly explicit: readonly string[];
  readonly options: ReviewOptions;
  readonly retry: Retry;
};
const RANGE_KEYS = ["scope", "old_base", "old_head"] as const;
const AUTHOR_EVENTS = ["self-review", "complete", "select"] as const;
const scalar = (v: unknown): unknown => (v === undefined ? null : v);

/** `orch_review_rounds._review_author_runs`: implementer/orchestrator run keys for `ref`. */
export function reviewAuthorRuns(
  path: string,
  ref: unknown,
  names: ReadonlySet<string>,
  aliases: Aliases,
  options: AuthorRunsOptions = {},
): Set<string> {
  const {
    strict = false,
    roles = ["implementer"],
    key = ledgerRefKey,
    shadowMatch = (_r, ok) => ok,
  } = options;
  const refKey = key(ref);
  const runs = new Set<string>();
  for (const [, raw] of reviewEntries(path, { events: AUTHOR_EVENTS, strict })) {
    const [event, role] = [raw.get("event"), scalar(raw.get("role"))];
    const okRole =
      (roles.includes("implementer") && event === "self-review") ||
      ((event === "complete" || event === "select") && roles.includes(String(entryRole({ role }))));
    if (!okRole) continue;
    const [repo, rref] = [scalar(raw.get("repo")), scalar(raw.get("ref"))];
    const name = aliasRepo(repo, aliases);
    const matched = name !== null && names.has(name) && key(rref) === refKey;
    if (!shadowMatch({ event, repo, ref: rref, role }, matched, "author", repo)) continue;
    for (const f of ["run_id", "worker_run"] as const) {
      const id = runKey(raw.get(f));
      if (id !== undefined) runs.add(id);
    }
  }
  return runs;
}

/** `orch_review_receipts.validate_review_evidence`: checks same-range `--resolves`, defers git cases. */
export function validateReviewEvidence(input: EvidenceInput): string | undefined {
  const { effective, n, rows, explicit, options, retry } = input;
  if (RANGE_KEYS.some((k) => Object.hasOwn(effective, k)))
    throw new Defer("range-diff evidence verification is not ported");
  if (explicit.length > 0 && rows.slice(0, n - 1).some((r) => r.scope === "merge-resolution"))
    throw new Defer("merge-resolution resolution history is not ported");
  if (explicit.length === 0) return undefined;
  const checked = checkResolutions(effective, n, options, explicit, rows, retry);
  if (checked.kind === "invalid") return checked.message;
  const blocks = checked.resolutions.some(
    ([round, prior]) => !["clean", "nonblocking"].includes(reviewOutcome(prior, round, options)),
  );
  if (truthy(effective.delta_from) && blocks)
    throw new Defer("delta resolution verification requires git checks");
  if (checked.resolutions.some(([, p]) => p.base !== effective.base || p.head !== effective.head))
    throw new Defer("cross-range resolution verification requires git checks");
  return undefined;
}

/** Silent defer before any write, lockfile, or output for unported round flags. */
export function deferUnsupportedRound(a: Row): void {
  if (truthy(a.adjudicate)) throw new Defer("--adjudicate is not ported");
  if (a.merge_from !== undefined && a.merge_from !== null)
    throw new Defer("--merge-from is not ported");
}

/** Production `TailHooks` with silent defers for `--adjudicate`, dirty r1 manifest, and CI. */
export const nodeTailHooks = (input: {
  readonly adjudicate: boolean;
  readonly validateEvidence: TailHooks["evidence"];
}): TailHooks => ({
  adjudications: () =>
    input.adjudicate
      ? (() => {
          throw new Defer("--adjudicate is not ported");
        })()
      : [],
  evidence: input.validateEvidence,
  manifest: () => {
    throw new Defer("dirty first-round manifest is not ported");
  },
  ci: () => {
    throw new Defer("review CI read is not ported");
  },
});
