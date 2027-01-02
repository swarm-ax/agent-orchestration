// Open findings of a delta history that lie on its single chain. Others need the inherited walk.
import * as rev from "../review/entry.ts";
import { defer } from "./complex-ref.ts";
import { directMerge, listed } from "./delta-ranges-evidence.ts";
import {
  ancestor,
  keyOf,
  mayMatch,
  mayText,
  readOnly,
  within,
  type Range,
} from "./delta-ranges-match.ts";
import {
  byAuthor,
  deltaOf,
  indexedFinding,
  rangeOf,
  type Delta,
  type DeltaWalk,
  type Pair,
} from "./delta-ranges-walk.ts";
import { checkRecoveryHistory, recover, type AuthorPass } from "./delta-recovery.ts";

const openRows = (w: DeltaWalk): Pair[] => w.rows.filter(([, row]) => !w.ready(row));
/** Whether a finding of another base may belong to the chain. */
function reaches(w: DeltaWalk, open: readonly Pair[], dest: Range): boolean {
  const owns = open.map(([, row]) => rangeOf(row)).filter((r) => r.base !== dest.base);
  const inner = (own: Range) => {
    const commits = w.commits(own);
    return commits.size > 0 && within(commits, w.commits(w.target));
  };
  const may = (git: rev.Git) => owns.some((own) => w.links().some((l) => mayMatch(git, own, l)));
  const read = readOnly(w.from.git);
  return owns.some(inner) || may(read.git) || read.asked();
}
/** Whether full reviews of the landing alone decide: the last rows, on ranges of one base. */
function fullDecides(w: DeltaWalk, matching: readonly Pair[]): boolean {
  const { head } = w.target;
  if (w.crossed || matching.some(([, row]) => row.head !== head)) return false;
  if (w.all.every((row) => row.head === head)) return true;
  return (
    matching.some(([, row]) => row.result === "clean" && !byAuthor(row)) &&
    w.all.at(-1)?.head === head &&
    w.all.slice(matching[0]?.[0]).every((row) => row.head === head) &&
    !w.scoped(head)
  );
}
/** Keep the existing single-chain decision unless it would defer. */
function recoveryRoute(w: DeltaWalk, matching: readonly Pair[], dest: Range): string | undefined {
  // A chained merge right after the reviewed head has a check of its own.
  const merged = matching.some(([, row]) => {
    const span = { base: String(row.delta_from), head: String(row.head) };
    const line = deltaOf(row) ? Array.from(w.commits(span, "--first-parent")) : [];
    return line.length > 0 && w.commits(span, "--merges").has(line.at(-1) ?? "");
  });
  if (
    merged &&
    (!directMerge(w.all, w.all[0] ?? {}, w.target.head) ||
      w.all.some((r) => rev.truthy(r._implementer_run))) &&
    w.from.pol.lp.options["chain_automatic_merges"] !== false
  )
    defer("merge chain");
  const open = openRows(w);
  if (open.length === 0) return;
  if (open.some(([, row]) => !rev.truthy(row.run_id))) defer("missing delta run");
  const exact = matching.every(([, row]) => keyOf(rangeOf(row)) === keyOf(dest));
  if (matching.every(([, row]) => !deltaOf(row))) {
    if (!fullDecides(w, matching)) return "full review over delta history";
  } else if (
    !(exact && matching.length === 1) &&
    !directMerge(w.all, w.all[0] ?? {}, w.target.head)
  )
    return "multiple delta destinations";
  if (reaches(w, open, dest)) return "cross-base delta";
  return undefined;
}
/** Only former deferrals need the wider walk. Check its exclusions before delta advice. */
export function checkOpen(
  w: DeltaWalk,
  matching: readonly Pair[],
  authorPass: AuthorPass,
  dest: Range = w.target,
): (beforeReplay: () => void) => rev.Row[] {
  const reason = recoveryRoute(w, matching, dest);
  if (reason === undefined)
    return (beforeReplay) => chainFindings(w, matching, authorPass, beforeReplay, dest);
  const plan = checkRecoveryHistory(w, matching, reason, authorPass);
  return (beforeReplay) => recover(w, matching, plan, beforeReplay);
}
/** Python also carries findings back to a predecessor that the landing range matches. */
function returns(w: DeltaWalk, heads: readonly string[]): boolean {
  const [{ git, asked }, { base, head }] = [readOnly(w.from.git), w.target];
  const text = (from: string, to: string) => mayText(git, w.paths, from, to);
  const same = (from: string) => mayMatch(git, w.target, { base, head: from });
  return heads.some((from) => text(from, head) || text(head, from) || same(from)) || asked();
}
/** A fix clears a later finding only when no merge or other branch may drop it before the landing. */
function linear(w: DeltaWalk, heads: ReadonlySet<string>, scope: Range = w.target): boolean {
  const commits = w.commits(scope);
  return w.commits(scope, "--merges").size === 0 && Array.from(heads).every((h) => commits.has(h));
}
function checkLinearHistory(w: DeltaWalk, reason: string): void {
  const { base, head } = w.target;
  const seen = new Set<string>();
  if (w.crossed || w.paths.length || !ancestor(w.from.git, base, head)) defer(reason);
  for (const row of w.all) {
    const span = deltaOf(row);
    if (w.scoped(row.head) || listed(row).length || row._rewritten === true || byAuthor(row))
      defer(reason);
    if (
      span &&
      (!seen.has(span.from) ||
        span.from === span.head ||
        !ancestor(w.from.git, span.from, span.head))
    )
      defer(reason);
    seen.add(String(row.head));
  }
  if (!linear(w, seen)) defer(reason);
}
/** With no fixes, a blocking destination inherits its predecessors and any contained
 * findings recorded after the first linked review. Intermediate heads do not move that cutoff. */
function inherited(w: DeltaWalk, heads: Set<string>, first: number, reason: string): rev.Row[] {
  checkLinearHistory(w, reason);
  const { base, head } = w.target;
  if (returns(w, Array.from(heads))) defer(reason);
  const read = readOnly(w.from.git);
  // Dirty reviews defer at admission. Python only searches for contained rows
  // when its finding index is populated, even if a clean result blocks.
  const searchContained = w.all.some(indexedFinding);
  const result: rev.Row[] = [];
  for (const [i, row] of openRows(w)) {
    if (row.head === head) continue;
    if (!heads.has(String(row.head))) {
      if (i <= first) {
        // An older finding may still match a predecessor through a preserved patch.
        if (
          Array.from(heads).some((h) => mayMatch(read.git, rangeOf(row), { base, head: h })) ||
          read.asked()
        )
          defer(reason);
        continue;
      }
      if (!searchContained) defer(reason);
      // Python records a full review before evaluating its own findings. A clean
      // result can still block, so include the current one-based row in the scan.
      if (w.all.slice(i - 1).some((r) => !deltaOf(r) && (r.result === "clean" || w.ready(r))))
        defer(reason);
    }
    result.push(row);
  }
  return result;
}
function recoveryReason(
  w: DeltaWalk,
  open: readonly Pair[],
  heads: Set<string>,
  delta: Delta,
  ready: boolean,
  dest: Range,
): string | undefined {
  const inside = ([, r]: Pair) => r.base === delta.base && heads.has(String(r.head));
  const start = w.rows.find(inside)?.[0] ?? 0;
  for (const [i, x] of open) {
    if (x.base !== delta.base || x.head === delta.head) continue;
    if (!heads.has(String(x.head))) return "finding outside delta history";
    if (i > start && (!ready || !linear(w, heads, dest) || w.scoped(delta.head)))
      return "contained recovery target";
  }
  return undefined;
}
/** The findings that the one delta of the landing leaves open on its chain. */
function chainFindings(
  w: DeltaWalk,
  matching: readonly Pair[],
  authorPass: AuthorPass,
  beforeReplay: () => void,
  dest: Range,
): rev.Row[] {
  const [open, pair] = [openRows(w), matching.find(([, row]) => deltaOf(row) !== undefined)];
  const delta = pair && deltaOf(pair[1]);
  if (open.length === 0 || !pair || !delta) return [];
  if (matching.length > 1) defer("multiple delta destinations");
  const [n, row] = pair;
  const ready = w.ready(row);
  if (!ready && !w.covers(delta.base, delta.from, n)) defer("blocking delta without coverage");
  const { heads, first } = w.chain(n, delta);
  const reason = recoveryReason(w, open, heads, delta, ready, dest);
  if (reason !== undefined && (w.crossed || w.all.some((r) => w.scoped(r.head)))) {
    const plan = checkRecoveryHistory(w, matching, reason, authorPass);
    return recover(w, matching, plan, beforeReplay);
  }
  if (reason !== undefined) return ready ? defer(reason) : inherited(w, heads, first, reason);
  if (ready) return [];
  if (returns(w, Array.from(heads))) defer("contained recovery target");
  const runs = w.needs(n, delta);
  return open.flatMap(([, x]) =>
    x.base === delta.base && runs.includes(String(x.run_id)) ? [x] : [],
  );
}
