// One snapshot per reading of the ledger. Only immutable object queries are shared:
// no refs, worktree attributes, driver configuration, failed reads or replays.
import * as rev from "../review/entry.ts";
import { Defer } from "../review/report-text.ts";
import { defer } from "./complex-ref.ts";
import { directMerge } from "./delta-ranges-evidence.ts";
import { LandingError } from "./entry.ts";
import type { RC } from "./node-review-context.ts";

type Git = rev.Git;
/** Decides a comparison that the probe leaves to a Git replay. `key` names the compared trees and
 * `proven` is what plain reads establish about them, if anything. */
export type Replay = (
  key: string,
  execute: () => boolean,
  proven: () => boolean | undefined,
) => boolean;

function stable(args: readonly string[]): boolean {
  const [cmd] = args;
  const last = args.at(-1) ?? "";
  if (cmd === "rev-parse") return rev.isCommitSha(last.split("^")[0] ?? "");
  if (cmd === "rev-list") return last.split("..").every(rev.isCommitSha);
  if (cmd === "merge-base") return args.slice(-2).every(rev.isCommitSha);
  if (cmd === "diff-tree") return args.slice(-3, -1).every(rev.isCommitSha);
  if (cmd === "cat-file") return args[1] === "blob" && rev.isCommitSha(last.split(":")[0] ?? "");
  return cmd === "merge-file" && args.includes("--stdout") && args.slice(-3).every(rev.isCommitSha);
}

export function snapshot(git: Git): Git {
  const reads = new Map<string, ReturnType<Git>>();
  return (args, input) => {
    if (input !== undefined || !stable(args)) return git(args, input);
    const key = args.join("\0");
    const previous = reads.get(key);
    if (previous) return previous;
    const result = git(args);
    // Two known commits stay unrelated, so a clean "not an ancestor" is an answer too.
    const read = result.code === 0 || (result.code === 1 && args[1] === "--is-ancestor");
    if (read && result.stderr === "") reads.set(key, result);
    return result;
  };
}

const MAX_PLANS = 32;
/** Before any replay: look for outcomes of the undecided comparisons that lead to a native answer.
 * Throws the first defer when every combination defers. Past the bound the question stays open and
 * the replay decides, so the bound never takes an answer away. */
export function explore(read: (replay: Replay) => unknown): void {
  const proofs = new Map<string, boolean | undefined>();
  const pending = [new Map<string, boolean>()];
  let reason: Defer | undefined;
  for (let n = 0; n < MAX_PLANS; n++) {
    const chosen = pending.pop();
    if (!chosen) break;
    const replay: Replay = (key, _execute, proven) => {
      if (!proofs.has(key)) proofs.set(key, proven());
      const known = proofs.get(key) ?? chosen.get(key);
      if (known !== undefined) return known;
      pending.push(new Map(chosen).set(key, false));
      chosen.set(key, true);
      return true;
    };
    try {
      read(replay);
      return;
    } catch (e) {
      if (e instanceof LandingError) return;
      if (!(e instanceof Defer)) throw e;
      reason ??= e;
    }
  }
  if (reason && pending.length === 0) throw reason;
}

/** Under the lock: Git decides. `plan` is explored before the first replay, each distinct replay
 * runs once, and a defer that would follow one becomes a hold. */
export function settle<T>(plan: (replay: Replay) => unknown, read: (replay: Replay) => T): T {
  const answers = new Map<string, boolean>();
  const state = { replayed: false };
  try {
    return read((key, execute) => {
      const known = answers.get(key);
      if (known !== undefined) return known;
      if (!state.replayed) explore(plan);
      state.replayed = true;
      const same = execute();
      answers.set(key, same);
      return same;
    });
  } catch (e) {
    if (!state.replayed || !(e instanceof Defer)) throw e;
    throw new LandingError(
      "could not verify the reviewed patch with Git; re-review the current range",
    );
  }
}

export function reports(
  text: Set<string>,
  equiv: Map<string, string>,
  target: string,
  full: boolean,
): string[] {
  const capped = (items: string[]) =>
    full || items.length <= 10
      ? items
      : [...items.slice(0, 10), `… ${items.length - 10} more (rerun with --full)`];
  const lines = [
    ...capped(
      [...text].sort().map((k) => "review evidence: text-only delta " + k + " -> " + target),
    ),
    ...capped(
      [...equiv.keys()].sort().map((k) => "review evidence: " + String(equiv.get(k)) + " " + k),
    ),
  ];
  return lines;
}

export function requireLinear(git: Git, prior: string, head: string, reason = "merge chain"): void {
  const merges = git(["rev-list", "--merges", "-1", prior + ".." + head]);
  if (merges.code !== 0 || merges.text.trim()) defer(reason);
}

export function checkRangeObjects(
  rc: RC,
  rows: readonly rev.Row[],
  base: string,
  head: string,
): void {
  for (const r of rows)
    if (rev.reviewCommit(rc.git, r.base) !== r.base || rev.reviewCommit(rc.git, r.head) !== r.head)
      defer("non-commit review object");
  const { localTip, localRemote } = rc.pre.li;
  // A supplied base that is its own merge base is never replaced, whatever base the rows have.
  if (
    (localTip !== null && rows.some((r) => r.base !== base)) ||
    ((localTip !== null || localRemote !== null) &&
      rev.uniqueMergeBase(rc.git, base, head) !== base)
  )
    defer("local review base");
  if (rc.pol.lp.options["chain_automatic_merges"] !== false) {
    const shallow = rc.git(["rev-parse", "--is-shallow-repository"]);
    if (shallow.code !== 0 || shallow.text.trim() !== "false") defer("shallow history");
    for (const r of rows)
      if (r.head !== head && !directMerge(rows, r, head))
        requireLinear(rc.git, String(r.head), head);
  }
}
