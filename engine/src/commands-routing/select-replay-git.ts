import { orchCommand } from "../commands/landing/command.ts";
import { truthy, type Row } from "../commands/review/projection.ts";
import { isCommitSha, reviewCommit, uniqueMergeBase, type Git } from "../commands/review/refs.ts";
import { checkoutGit } from "../core/git-checkout.ts";
import { GIT_TIMEOUT_MS } from "../core/git-exec.ts";
import { correctionActionArgs } from "./select-correction-authors.ts";
import { unsupported, type Replay } from "./select-correction-policy.ts";

/** Only compare ranges rooted at the same commit. A base update can require a writing merge-tree. */
export function replayGit(
  { root, env, range }: Replay,
  spend: Row,
  snapshots: readonly Row[],
): Git {
  const { base } = range;
  const git = checkoutGit({ cwd: root, env: env.env }, () => GIT_TIMEOUT_MS);
  for (const row of [spend, ...snapshots]) {
    if (
      row.base !== base ||
      typeof row.head !== "string" ||
      !isCommitSha(row.head) ||
      uniqueMergeBase(git, base, row.head) !== base ||
      (row === spend && truthy(row.worker_run)) ||
      (row.cycle !== undefined && typeof row.cycle !== "string")
    )
      return unsupported();
  }
  return git;
}

/** classify_version on a common merge base compares the two root trees. */
export function compareTrees(
  git: Git,
  spend: Row,
): (prior: Row, base: string, head: string) => boolean {
  const target = spend.version_target;
  if (
    target !== undefined &&
    target !== null &&
    (!Array.isArray(target) ||
      target.length !== 3 ||
      typeof target[0] !== "string" ||
      typeof target[1] !== "string" ||
      (target[2] !== null && typeof target[2] !== "string"))
  )
    unsupported();
  const trees = new Map<string, string>();
  const tree = (head: unknown): string => {
    if (typeof head !== "string" || !isCommitSha(head)) return unsupported();
    const cached = trees.get(head);
    if (cached !== undefined) return cached;
    if (reviewCommit(git, head) !== head) return unsupported();
    const result = git(["rev-parse", "--verify", "--end-of-options", head + "^{tree}"]);
    const oid = result.text.trim();
    if (result.code !== 0 || !isCommitSha(oid)) return unsupported();
    trees.set(head, oid);
    return oid;
  };
  return (prior: Row, base: string, head: string) => {
    if (prior.base !== base) return unsupported();
    return tree(prior.head) !== tree(head);
  };
}

export function correctionCoordinatesHold(
  input: Replay,
  tip: string,
  { repo, ref }: { repo: string; ref: string },
): string | undefined {
  const { root, env, range, call } = input;
  if (tip === range.base) return undefined;
  const git = checkoutGit({ cwd: root, env: env.env }, () => GIT_TIMEOUT_MS);
  if (uniqueMergeBase(git, tip, range.head) === range.base) return undefined;
  const retry = orchCommand(
    correctionActionArgs(input, ref),
    "land-check",
    ["--repo", root, "--repo-name", repo, "--ref", ref, "--risk", call.risk || "high"],
    ["assets", "ledger"],
  );
  return `recover the full PR range with ${retry} --head ${range.head}`;
}
