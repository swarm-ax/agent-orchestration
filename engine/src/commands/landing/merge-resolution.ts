import * as rev from "../review/entry.ts";
import { preservesPatch } from "../review/merge-patch.ts";
import { checkedRangeDiffs } from "../review/mixed-history.ts";
import { defer } from "./complex-ref.ts";
import type { ScopeContext } from "./contributing-scope.ts";
import * as ld from "./entry.ts";
import { sameFamily } from "./merge-chain.ts";
import { loadCat, type RC } from "./node-review-context.ts";
type Row = rev.Row;
type Rows = readonly Row[];

// Recheck the resolution against the landing snapshot, including the authors of both ranges.
export function checkedMerge(rc: RC, rows: Rows, ctx: ScopeContext): ReadonlyMap<number, string> {
  const run = rc.a["_merge_run"];
  const resolution = rows.find((r) => r.scope === "merge-resolution" && r.run_id === run);
  if (
    typeof run !== "string" ||
    !resolution ||
    resolution.base !== rc.a["base"] ||
    resolution.head !== rc.a["head"]
  )
    return defer("range-diff");
  const options = rc.pol.lp.options as unknown as rev.ReviewOptions;
  const authorFor = (base: string, head: string) => ctx.authorFor(base, head) ?? {};
  const { errors } = checkedRangeDiffs(
    rows,
    {
      git: rc.git,
      repoDir: rc.pre.repoDir,
      a: { ...rc.a, cmd: "review-round" },
      env: rc.o.env,
      options,
      catalog: () => loadCat(rc.pre),
      authorFor,
      authorRuns: ctx.impl,
      preserves: (source, target) => preservesPatch(rc.git, source, target),
      allowSameFamily: (fam, cat) => sameFamily(rc, authorFor, cat, fam),
      chainAutomaticMerges: rc.pol.lp.options["chain_automatic_merges"] === true,
      crossFamilyHighRisk: rc.pol.lp.required,
    },
    () => defer("range-diff"),
  );
  for (const error of errors.values()) throw new ld.LandingError(error);
  return errors;
}

// The reviews lock covers this comparison and the append. Python deduplicates on the
// chain fields before adding the identity, timestamp and storage envelope.
export function identified(append: RC["appendMC"], id: Row | null | undefined): RC["appendMC"] {
  return (path, entry, keys) => {
    if (typeof entry["resolution_run"] === "string") {
      for (const [, row] of rev.ledgerEntries(path, { strict: true, validate: false })) {
        if (row.get("event") !== "merge-review-chain") continue;
        if (
          keys.every((k) =>
            k === "merges"
              ? JSON.stringify(row.get(k)) === JSON.stringify(entry[k])
              : row.get(k) === entry[k],
          )
        )
          return;
      }
    }
    append(path, id ? { ...entry, ref_identity: id } : entry, keys);
  };
}
