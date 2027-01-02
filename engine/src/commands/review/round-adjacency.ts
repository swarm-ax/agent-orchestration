import { possibleReviewSpend } from "./possible-spend.ts";
import type { CapBundle } from "./report-cap.ts";
import { preference, type Aliases } from "./round-adapters.ts";
import { asPyRow, type ScopeScan } from "./round-scope.ts";
import { classifySubject } from "./subject-identity.ts";

// validate_new_round breaks patch adjacency on the last unresolved deduplicated slot,
// even when the legacy spelling admitted the round. Reuse the locked admission scan.
function project(
  raw: string,
  requested: string | undefined,
  identity: Readonly<Record<string, unknown>> | undefined,
  aliases: Aliases,
  fetched: ReadonlySet<string>,
  scan: ScopeScan | undefined,
  assets: Parameters<typeof preference>[0],
) {
  if (requested === undefined || scan === undefined || scan.hits.length === 0) return undefined;
  const id = identity?.kind === "local" ? { ...identity, namespace: requested } : identity;
  const subject = classifySubject(
    {
      raw,
      requested,
      identity: asPyRow(id ?? {}),
      aliases,
      fetched,
      present: new Set(),
      history: [],
    },
    scan.hits.map(({ row }, i) => [i, row]),
  );
  const roundCounting =
    preference(assets, "review.round_counting") === "review" ? "review" : "patch";
  const view = possibleReviewSpend(subject, { roundCounting });
  const bundle: CapBundle = {
    slotRuns: view.slots.map<unknown>((slot) => slot.latest.row.get("run_id")),
    unresolved: view.unresolvedSlotDigests.size > 0,
    lowerDisplayCount: view.lowerDisplayCount,
    transferred: false, // Admission excludes repository transfers.
    rawRef: raw,
  };
  return { unresolvedSlot: view.slots.at(-1)?.unresolved === true, bundle };
}

type Identity = Readonly<Record<string, unknown>> | undefined;

// Each preflight and locked pass owns its snapshot. The report uses the same
// pre-write slots as validate_new_round, including when a run is amended.
export function reviewCountView(
  raw: string,
  aliases: Aliases,
  fetched: ReadonlySet<string>,
  assets: Parameters<typeof preference>[0],
): {
  prepare: (repo: string | undefined, identity: Identity, scan: ScopeScan | undefined) => void;
  unresolvedSlot: () => boolean;
  bundle: () => CapBundle | undefined;
} {
  let read: (() => ReturnType<typeof project>) | undefined;
  return {
    prepare(repo, identity, scan) {
      let cached: ReturnType<typeof project>;
      read = () => (cached ??= project(raw, repo, identity, aliases, fetched, scan, assets));
    },
    unresolvedSlot: () => read?.()?.unresolvedSlot === true,
    bundle: () => read?.()?.bundle,
  };
}
