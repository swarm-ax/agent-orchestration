// Pure-git patch preservation/comparison and ledger receipt helpers for `merge-resolution` turns.
import { cleanRef } from "../../projection/clean-ref.ts";
import { aliasRepo, type Aliases } from "../landing/identity.ts";
import { reviewEntries } from "./ledger-read.ts";
import {
  PyValueError,
  isCommitSha,
  reviewCommit,
  uniqueMergeBase,
  type CommitRange,
  type Git,
  type Row,
} from "./merge-chain.ts";
import { numberedRounds, reviewOutcome, type ReviewOptions } from "./outcome.ts";
import {
  resolutionIssue,
  resolutionSourceReady,
  resolutionTarget,
  reviewRowShape,
  runKey,
} from "./resolutions.ts";

export { reviewEntries, reviewOutcome };
export type { Aliases, ReviewOptions };

export const hasRangeDiff = (row: Row): boolean =>
  Object.hasOwn(row, "scope") || Object.hasOwn(row, "old_base") || Object.hasOwn(row, "old_head");

export const isSet = (v: unknown): boolean =>
  v !== undefined &&
  v !== null &&
  v !== false &&
  v !== 0 &&
  v !== "" &&
  (!Array.isArray(v) || v.length > 0);

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b))
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((x, i) => sameValue(x, b[i]))
    );
  const [ao, bo] = [a as Row, b as Row];
  const keys = Object.keys(ao);
  return (
    keys.length === Object.keys(bo).length &&
    keys.every((k) => Object.hasOwn(bo, k) && sameValue(ao[k], bo[k]))
  );
}

function stripIdentity(row: Row): Row {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row))
    if (k !== "ref_identity" && k !== "ref_shadow") out[k] = v;
  return out;
}

export type ReceiptOptions = {
  readonly shadowMatch?: ((row: Row, admitted: boolean, reader: string) => boolean) | undefined;
  readonly legacy?: boolean | undefined;
  readonly active?: boolean | undefined;
};

export function scopeReceiptOpts(
  inp: Readonly<{ effective: Row; rows: readonly Row[]; n: number; explicit: readonly string[] }>,
  shadowMatch: ReceiptOptions["shadowMatch"],
  idKind: unknown,
): ReceiptOptions {
  const active =
    hasRangeDiff(inp.effective) ||
    (inp.explicit.length > 0 &&
      inp.rows.slice(0, inp.n - 1).some((r) => r.scope === "merge-resolution"));
  return {
    shadowMatch,
    legacy: typeof idKind === "string" && ["pr", "issue", "unknown"].includes(idKind),
    active,
  };
}

const refKey = (v: unknown) => (typeof v === "string" ? cleanRef(v) : null);

/** `_implementation_receipts` (`orch_scope.py`): range-keyed scope receipts with conflict check. */
export function implementationReceipts(
  path: string,
  repo: string,
  ref: string,
  aliases: Aliases,
  opts?: ReceiptOptions,
) {
  if (opts?.active === false) return (): Row => ({});
  const byRange = new Map<string, Row[]>();
  const legacy = opts?.legacy === true;
  const expected = legacy ? refKey(ref) : ref;
  for (const [, raw] of reviewEntries(path, { events: ["implementation"], strict: true })) {
    const row = Object.fromEntries(raw) as Row;
    const actual = legacy ? refKey(row.ref) : row.ref;
    const hit = aliasRepo(row.repo, aliases) === repo && actual === expected;
    if (!(opts?.shadowMatch ? opts.shadowMatch(row, hit, "scope") : hit)) continue;
    if (typeof row.base !== "string" || typeof row.head !== "string") continue;
    const key = `${row.base}\0${row.head}`;
    const list = byRange.get(key) ?? [];
    list.push(legacy ? { ...row, ref } : row);
    byRange.set(key, list);
  }
  return (base: string, head: string): Row => {
    const rows = byRange.get(`${base}\0${head}`) ?? [];
    const first = rows[0];
    if (first === undefined) return {};
    const snap = stripIdentity(first);
    for (let i = 1; i < rows.length; i++)
      if (!sameValue(stripIdentity(rows[i] as Row), snap))
        throw new PyValueError("reconcile conflicting scope author receipts for the current range");
    return first;
  };
}

/** `_review_resolution_rows` (`orch_review_rounds.py`) for non-delta earlier rows. */
export function resolveEarlierRows(
  earlier: readonly Row[],
  options: ReviewOptions,
  implementerRuns: ReadonlySet<string>,
): Row[] {
  const counts = numberedRounds(earlier, { round_counting: options.round_counting });
  const targets = new Map<string, readonly [Row, number]>();
  return earlier.map((raw, idx) => {
    const n = idx + 1;
    const key = runKey(raw.run_id);
    const impl = key !== undefined && implementerRuns.has(key);
    const row: Record<string, unknown> = {
      ...raw,
      _cap_round: counts[idx] ?? 0,
      _implementer_run: impl,
    };
    if (Object.hasOwn(row, "resolves") && (!hasRangeDiff(row) || isSet(row.delta_from))) {
      const ready = !impl && resolutionSourceReady(row, n, options);
      const listed = Array.isArray(row.resolves) ? (row.resolves as string[]) : [];
      row.resolves = ready
        ? listed.filter((id) => {
            const t = targets.get(id);
            return t !== undefined && resolutionIssue(row, t[0], t[1], options) === undefined;
          })
        : [];
    }
    if (typeof raw.run_id === "string" && resolutionTarget(row)) targets.set(raw.run_id, [row, n]);
    return row;
  });
}

/** `_merge_source_reviews` (`orch_review_ranges.py`) over non-delta earlier rows. */
export function mergeSourceReviews(
  old: CommitRange,
  earlier: readonly (readonly [number, Row])[],
  oldReviews: (readonly [number, Row])[],
  prefixHeads: ReadonlySet<string>,
  preserves: (source: CommitRange, target: CommitRange) => boolean,
): (readonly [number, Row])[] | string {
  for (const [n, prior] of earlier) {
    const [pBase, pHead] = [prior.base, prior.head];
    if (
      typeof pBase !== "string" ||
      typeof pHead !== "string" ||
      pBase === "" ||
      prior.dirty !== false
    )
      continue;
    if (
      (pBase === old[0] && pHead === old[1]) ||
      (prior.result === "clean" && !isSet(prior.resolves))
    )
      continue;
    if (prefixHeads.has(pHead) || preserves([pBase, pHead], old)) oldReviews.push([n, prior]);
  }
  if (oldReviews.some(([, p]) => !reviewRowShape(p) || typeof p.run_id !== "string"))
    return "repair the malformed review evidence on the previously reviewed range";
  const resolved = new Set<string>();
  for (const [, r] of oldReviews) {
    if (hasRangeDiff(r) && !isSet(r.delta_from)) continue;
    for (const run of Array.isArray(r.resolves) ? (r.resolves as unknown[]) : [])
      if (typeof run === "string") resolved.add(run);
  }
  return oldReviews.filter(([, r]) => {
    const key = runKey(r.run_id);
    return key === undefined || !resolved.has(key);
  });
}

function replayTree(
  git: Git,
  oldBase: string,
  oldHead: string,
  newBase: string,
  forward: boolean,
): string | undefined {
  let res = git(["merge-tree", "--write-tree", `--merge-base=${oldBase}`, newBase, oldHead]);
  if (res.code === 129 && forward && uniqueMergeBase(git, newBase, oldHead) === oldBase)
    res = git(["merge-tree", "--write-tree", newBase, oldHead]);
  const tree = res.code === 0 ? res.text.trim() : "";
  return isCommitSha(tree) ? tree : undefined;
}

/** Pure-git patch preservation check matching `VersionObservation.preserves`. */
export function preservesPatch(git: Git, source: CommitRange, target: CommitRange): boolean {
  if ([source[0], source[1], target[0], target[1]].some((s) => reviewCommit(git, s) !== s))
    return false;
  const [a, b] = [
    uniqueMergeBase(git, source[0], source[1]),
    uniqueMergeBase(git, target[0], target[1]),
  ];
  if (a === undefined || b === undefined) return false;
  const [oldTree, newTree] = [
    git(["rev-parse", `${source[1]}^{tree}`]).text.trim(),
    git(["rev-parse", `${target[1]}^{tree}`]).text.trim(),
  ];
  if (!isCommitSha(oldTree) || !isCommitSha(newTree)) return false;
  if (a === b) return oldTree === newTree;
  return (
    git(["merge-base", "--is-ancestor", a, b]).code === 0 &&
    replayTree(git, a, source[1], b, true) === newTree
  );
}
