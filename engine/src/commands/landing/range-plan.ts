// One snapshot per reading of the ledger. Only immutable object queries are shared:
// no refs, worktree attributes, driver configuration, failed reads or replays.
import * as rev from "../review/entry.ts";
import { Defer } from "../review/report-text.ts";
import { defer } from "./complex-ref.ts";
import { directMerge } from "./delta-ranges-evidence.ts";
import { LandingError } from "./entry.ts";
import type { RC } from "./node-review-context.ts";
import type { LandingReviewEvidencePorts } from "./review-evidence.ts";

type Git = rev.Git;
type Match = ReturnType<LandingReviewEvidencePorts["landingReview"]>;
type Result = Match | LandingError;
type Proof = { key: string; expected: boolean; execute: () => boolean };
export type Replay = (
  key: string,
  estimate: boolean | undefined,
  execute: () => boolean,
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
    if (result.code === 0 && result.stderr === "") reads.set(key, result);
    return result;
  };
}

// A leaf contains the complete native answer, including recovery and evidence lines.
// Unknown comparisons branch only when reached. Repeated pairs share the same decision
// along a path. No evidence reader is called once execution begins.
type Leaf = { proofs: Proof[]; result: Result };
function leaves(read: (replay: Replay) => Match, rewritten: boolean): Leaf[] {
  const pending: Map<string, boolean>[] = [new Map<string, boolean>()];
  const plans: Leaf[] = [];
  while (pending.length) {
    const chosen = pending.pop();
    if (!chosen) break;
    const proofs = new Map<string, Proof>();
    const replay: Replay = (key, estimate, execute) => {
      const known = proofs.get(key);
      if (known) return known.expected;
      if (rewritten && estimate === undefined) return defer("replay of a rewritten delta");
      let expected = estimate ?? chosen.get(key);
      if (expected === undefined) {
        pending.push(new Map(chosen).set(key, true));
        expected = false;
        chosen.set(key, false);
      }
      proofs.set(key, { key, expected, execute });
      return expected;
    };
    let result: Result;
    try {
      result = read(replay);
    } catch (e) {
      if (!(e instanceof LandingError)) throw e;
      result = e;
    }
    plans.push({ proofs: Array.from(proofs.values()), result });
  }
  return plans;
}

export function planRanges(
  read: (replay: Replay) => Match,
  probe: boolean,
  rewritten = false,
): Match {
  const plans = leaves(read, rewritten);
  const answers = new Map<string, boolean>();
  for (const { proofs, result } of plans) {
    if (
      !probe &&
      !proofs.every(({ key, expected, execute }) => {
        let answer = answers.get(key);
        if (answer === undefined) {
          try {
            answer = execute();
          } catch (e) {
            if (!(e instanceof Defer)) throw e;
            throw new LandingError("restore readable Git replay output and rerun land-check");
          }
          answers.set(key, answer);
        }
        return answer === expected;
      })
    )
      continue;
    if (result instanceof LandingError) throw result;
    return result;
  }
  // A read-only witness is never enough to authorize a landing. If Git contradicts
  // the witness, stop natively without issuing a receipt or repeating the command.
  throw new LandingError(
    "could not verify the reviewed patch with Git; re-review the current range",
  );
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
