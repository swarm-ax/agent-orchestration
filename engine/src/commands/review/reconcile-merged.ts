// Lazy local closing of PRs an external queue merged (CRA P2-A.3): a PR's first review round asks
// local git whether the PRs this store still holds pending certifications for have landed on the
// target branch, and records lineage for the proven ones. No forge call, no output, and every
// doubt leaves the PR open.
import type { Exec } from "../../core/entry.ts";
import { runGit, spawnTextExec } from "../../core/entry.ts";
import { hermeticRange } from "../../review-pack/hermetic-git.ts";
import { collectMetrics } from "../../review-pack/lineage-section.ts";
import * as ss from "../../state-store/entry.ts";
import { replayObjects } from "../landing/admission-io.ts";
import type { Entry } from "./ledger-read.ts";
import type { RecordedTurn } from "./record-review.ts";
import type { RoundLineageTarget } from "./round-lineage.ts";

const PENDING_LIMIT = 32;
const PR_LIMIT = 16;
const SPINE = "--max-count=500";
/** No replace objects, programs or merge drivers can change what a merge proof reads. */
const PINNED = [
  "--no-replace-objects",
  ...[
    "core.fsmonitor=false",
    "core.hooksPath=/dev/null",
    "core.attributesFile=/dev/null",
    "merge.default=text",
    "merge.renormalize=false",
  ].flatMap((pair) => ["-c", pair]),
];
const NO_FETCH = { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0" };

export interface ReconcileInput {
  /** The round's dry pass; only a PR's first recorded review round reconciles. */
  readonly dry: RecordedTurn | undefined;
  /** The target branch's tip (`target.tip`), never the new PR's base: it may be a stacked PR's. */
  readonly tip: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The checkout the round reviews. */
  readonly repoDir: string;
  /** The same store target the round's lineage ports resolve. */
  readonly target: RoundLineageTarget;
  /** The review ledger's rows, as the dry pass loaded them: a second read costs as much again. */
  readonly entries: () => readonly Entry[];
  readonly nowMs?: number;
  readonly exec?: Exec;
}

interface Range {
  readonly base: string;
  readonly head: string;
}
type Git = (...args: string[]) => { readonly code: number; readonly out: string };

/** The PR's newest reviewed head and its full-range bases, newest first; an amend keeps its
 *  run's position, and a delta round's base (an earlier head) is not the PR's base. */
function reviewed(entries: readonly Entry[], repo: string, prRef: string) {
  const rounds = new Map<unknown, Entry[1]>();
  for (const [pos, row] of entries) {
    if (row.get("event") !== "review-round") continue;
    if (row.get("repo") === repo && row.get("ref") === prRef)
      rounds.set(row.get("run_id") ?? pos, row);
  }
  const rows = [...rounds.values()];
  const last = rows.at(-1);
  if (last === undefined) return undefined;
  const heads = new Set(rows.map((row) => row.get("head")));
  const bases = rows.map((row) => row.get("base")).filter((base) => !heads.has(base));
  return { head: last.get("head"), bases: bases.filter(ss.isFullOid).reverse() };
}

/** The base of a head that landed through a two-parent merge on the tip's first-parent line. */
function mergeBaseFromGit(git: Git, head: string, tip: string): string | undefined {
  const spine = new Set(git("rev-list", "--first-parent", SPINE, tip).out.split("\n"));
  const path = git("rev-list", "--parents", "--ancestry-path", SPINE, `${head}..${tip}`);
  const merge = path.out
    .split("\n")
    .map((line) => line.split(" "))
    .findLast(([commit = ""]) => spine.has(commit));
  const [, first, second, ...more] = merge ?? [];
  if (first === undefined || second === undefined || more.length > 0) return undefined;
  const base = git("merge-base", first, head);
  return base.code === 0 ? base.out : undefined;
}

/**
 * The range to close `head` with when git proves it is in `tip`: an ancestor of it, or (squash and
 * rebase merges) a change whose three-way merge onto `tip` leaves `tip`'s tree as it is.
 */
function mergedRange(
  git: Git,
  head: string,
  tip: string,
  bases: readonly string[] | undefined,
): Range | undefined {
  const ancestry = git("merge-base", "--is-ancestor", head, tip).code;
  if (ancestry !== 0 && ancestry !== 1) return undefined;
  let base = bases?.find((from) => git("merge-base", "--is-ancestor", from, tip).code === 0);
  if (base === undefined && ancestry === 0) base = mergeBaseFromGit(git, head, tip);
  if (base === undefined) return undefined;
  const trees = git("rev-parse", `${base}^{tree}`, `${head}^{tree}`, `${tip}^{tree}`);
  const [from, to, at] = trees.out.split("\n");
  if (trees.code !== 0 || from === to) return undefined; // An empty PR proves nothing.
  if (ancestry === 0) return { base, head };
  // In-tree attributes could name a merge driver that keeps the tip's side (git >= 2.41).
  const empty = git("hash-object", "-t", "tree", "/dev/null").out;
  const merge = ["merge-tree", "--write-tree", `--merge-base=${base}`, tip, head];
  const result = git(`--attr-source=${empty}`, ...merge);
  return result.code === 0 && result.out === at ? { base, head } : undefined;
}

/** The pending PRs other than the round's own, read without a write lock. */
function pending(path: string, repo: string, prRef: string): ss.PendingLineagePr[] {
  const access = ss.openSafeLineageReader(path);
  if (access.kind !== "ok") return [];
  try {
    return ss.listPendingLineagePrs(access.store, repo, prRef, PENDING_LIMIT).slice(0, PR_LIMIT);
  } finally {
    access.store.close();
  }
}

function proven(input: ReconcileInput, tip: string, repo: string, open: ss.PendingLineagePr[]) {
  const replay = replayObjects(input.exec ?? spawnTextExec);
  const env = { ...input.env, ...NO_FETCH, GIT_ATTR_NOSYSTEM: "1" };
  const options = { cwd: input.repoDir, env, keepEnv: Object.keys(env) };
  const git: Git = (...args) => {
    const result = runGit(replay.exec, [...PINNED, ...args], options);
    return { code: result.code, out: result.stdout.trim() };
  };
  try {
    const entries = input.entries();
    return open.flatMap(({ prRef, head }) => {
      const ledger = reviewed(entries, repo, prRef);
      // A newer round than the certified head decides which head must have landed.
      const at = ledger === undefined ? head : ledger.head;
      if (!ss.isFullOid(at)) return [];
      const range = mergedRange(git, at, tip, ledger?.bases);
      return range === undefined ? [] : [{ prRef, ...range }];
    });
  } finally {
    replay.close();
  }
}

/** Metrics outside SQLite, then one writer for the batch. */
function record(
  input: ReconcileInput,
  path: string,
  repo: string,
  merged: ReturnType<typeof proven>,
) {
  const context = { cwd: input.repoDir, env: input.env };
  const linkedIssues: string[] = [];
  const nowMs = input.nowMs ?? Date.now();
  const closings = merged.flatMap(({ prRef, base, head }) => {
    const metrics = collectMetrics(hermeticRange(base, head, context));
    if (metrics === undefined) return []; // A changed path is not UTF-8.
    const { prodFiles, allFiles, effectiveLoc: prodLoc } = metrics;
    const closing = { repo, prRef, prodFiles, allFiles, prodLoc, linkedIssues };
    return [{ ...closing, closedHeadSha: head, nowMs }];
  });
  if (closings.length === 0) return;
  const access = ss.openOrCreateLineageStore(path, { nowMs });
  if (access.kind !== "ok") return;
  try {
    for (const closing of closings) ss.recordMergedLineage(access.store, closing);
    ss.pruneLineageIfDue(access.store, nowMs);
  } finally {
    access.store.close();
  }
}

/**
 * Closes the lineage of PRs that landed without this host seeing it, before the first round reads
 * its start. Call it outside the reviews lock. It prints nothing and never throws.
 *
 * @public
 */
export function reconcileMergedLineage(input: ReconcileInput): void {
  const { dry, tip, env } = input;
  if (dry?.kind !== "recorded" || dry.repeated || dry.earlier.length > 0) return;
  const { event, repo, ref } = dry.row;
  if (event !== "review-round" || typeof repo !== "string" || typeof ref !== "string") return;
  if (!ss.isFullOid(tip) || env.AO_NO_DAEMON === "1") return;
  try {
    const store = ss.resolveLineageStorePath({ env, cwd: input.repoDir, ...input.target });
    if (store.kind !== "path") return;
    const open = pending(store.path, repo, ref);
    if (open.length === 0) return;
    const merged = proven(input, tip, repo, open);
    if (merged.length > 0) record(input, store.path, repo, merged);
  } catch {
    // Best effort: the PRs stay pending, and a later first round asks again.
  }
}
