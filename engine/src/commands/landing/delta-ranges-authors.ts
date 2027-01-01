// Author receipts along a delta history. land-check answers only what no receipt can change.
import * as rev from "../review/entry.ts";
import { defer } from "./complex-ref.ts";
import { contributingScope } from "./contributing-scope.ts";
import { ancestor, keyOf, mayMatch, readOnly, type Range } from "./delta-ranges-match.ts";
import { byAuthor, rangeOf, type DeltaWalk, type Pair } from "./delta-ranges-walk.ts";
import { LandingError } from "./entry.ts";
import { PyValueError } from "./forge/errors.ts";
import { loadCat, type RC } from "./node-review-context.ts";
import { receiptFor } from "./review-authors.ts";
/** Whether a conflict may reach the landing through a link that `contributingScope` does not
 * follow: an allowed text file, an automatic merge or another base. */
function mayLose(git: rev.Git, w: DeltaWalk, bad: ReadonlySet<string>): boolean {
  if (!w.crossed && w.paths.length === 0 && w.commits(w.target, "--merges").size === 0)
    return false;
  const ranges = [...w.links(), ...w.all.map(rangeOf)];
  const reached = (range: Range) =>
    w.links().some((link) => keyOf(link) === keyOf(range)) ||
    ranges.some((r) => {
      if (keyOf(r) === keyOf(range)) return false;
      return ancestor(git, range.head, r.head) || mayMatch(git, range, r);
    });
  // The pass under the lock reads the receipts of the landing range itself.
  return ranges.some((r) => bad.has(keyOf(r)) && keyOf(r) !== keyOf(w.target) && reached(r));
}
/** Conflicting receipts: only a hold that the pass under the lock surely gives may go on. */
function checkConflicts(
  rc: RC,
  w: DeltaWalk,
  read: (r: Range) => rev.Row,
  bad: ReadonlySet<string>,
  lines: readonly string[],
): void {
  const authorFor = (base: string, head: string) => {
    if (bad.has(keyOf({ base, head }))) throw new LandingError("conflicting receipts");
    return read({ base, head });
  };
  const scope = { authorFor, catalog: (): unknown => loadCat(rc.pre), impl: new Set<string>() };
  const { git, asked } = readOnly(rc.git);
  try {
    contributingScope({ ...rc, git }, scope, w.all, w.target);
  } catch (err) {
    if (!(err instanceof LandingError)) throw err;
    // That hold precedes the evidence lines, which Python prints first.
    if (lines.length > 0) defer("conflicting scope on a carried review");
    return;
  }
  // The pass under the lock reads the landing range only for a review by someone else.
  const own = w.all.filter((row) => keyOf(rangeOf(row)) === keyOf(w.target));
  const unread = own.every(byAuthor);
  if ((unread && bad.has(keyOf(w.target))) || mayLose(git, w, bad) || asked())
    defer("conflicting scope on a contributing range");
}
export type AuthorPass = {
  readonly check: (reviews: readonly Pair[]) => void;
  readonly asks: boolean;
};

/** Returns the check that a landing that passes still needs. */
export function checkAuthors(
  rc: RC,
  w: DeltaWalk,
  matching: readonly Pair[],
  lines: readonly string[],
): AuthorPass {
  const { lp } = rc.pol;
  const issues: string[] = [];
  const receipt = receiptFor(lp, rc.entries ?? [], (line) => void issues.push(line));
  const read = ({ base, head }: Range) => receipt(base, head);
  const bad = new Set<string>();
  const authored = (range: Range) => {
    try {
      return Object.keys(read(range)).length > 0;
    } catch (err) {
      if (!(err instanceof PyValueError)) throw err;
      bad.add(keyOf(range));
      return false;
    }
  };
  const landing = authored(w.target);
  // Python asks for no receipt of a review by the author.
  const scoped = w.all.filter((row) => !byAuthor(row) && (authored(rangeOf(row)) || landing));
  if (issues.length > 0) defer("scoped predecessor qualification");
  if (bad.size > 0) checkConflicts(rc, w, read, bad, lines);
  // A scoped reviewer makes Python load the catalog, which its landing receipt then names.
  const family = matching.every(([, row]) => rev.truthy(row.family));
  const loaded = lp.required || lp.signal !== "none" || family;
  const asks = !loaded && scoped.some((row) => row.role === "reviewer");
  return {
    asks,
    check: (reviews) => {
      if (asks && !reviews.every(([, row]) => byAuthor(row)))
        defer("scoped predecessor qualification");
    },
  };
}
