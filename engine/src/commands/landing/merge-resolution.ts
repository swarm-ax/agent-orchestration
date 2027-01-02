import * as rev from "../review/entry.ts";
import { preservesPatch } from "../review/merge-patch.ts";
import { checkedRangeDiffs } from "../review/mixed-history.ts";
import { defer } from "./complex-ref.ts";
import type { ScopeContext } from "./contributing-scope.ts";
import * as ld from "./entry.ts";
import { isolatedGit } from "./merge-admission.ts";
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
  // The adapter ran since admission. Do not remerge after a configuration change.
  isolatedGit(rc.pre.repoDir, rc.o.env);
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

export function identified(append: RC["appendMC"], id: Row | null | undefined): RC["appendMC"] {
  return id ? (l, e, k) => append(l, { ...e, ref_identity: id }, k) : append;
}

// reviewWriter calls admit under the ledger writer lock, before rotation. Match
// Python's keys, which exclude the timestamp, ref identity and storage envelope.
export function appendChain(
  write: import("../review/review-append.ts").ReviewWrite,
  path: string,
  entry: Row,
  keys: readonly string[],
): string | undefined {
  const duplicate = "duplicate resolution chain";
  const hold = write(entry, () => {
    if (typeof entry.resolution_run !== "string") return undefined;
    const options = { strict: true, validate: false, events: ["merge-review-chain"] };
    for (const [, row] of rev.reviewEntries(path, options)) {
      if (
        keys.every((k) =>
          k === "merges"
            ? JSON.stringify(row.get(k)) === JSON.stringify(entry[k])
            : row.get(k) === entry[k],
        )
      )
        return duplicate;
    }
    return undefined;
  });
  return hold === duplicate ? undefined : hold;
}
