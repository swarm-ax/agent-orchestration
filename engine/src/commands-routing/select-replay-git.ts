import { truthy, type Row } from "../commands/review/projection.ts";
import { isCommitSha, reviewCommit, uniqueMergeBase, type Git } from "../commands/review/refs.ts";
import { checkoutGit } from "../core/git-checkout.ts";
import { GIT_TIMEOUT_MS } from "../core/git-exec.ts";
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

/** Scope checks only inspect rows anchored in the original or current commit set. */
export function requireSingleAuthor({ range, host, call }: Replay, git: Git, spend: Row): void {
  if (spend.implementer !== call.implementer) unsupported();
  const { base, head } = range;
  const commits = new Set<string>();
  for (const tip of new Set([head, String(spend.head)])) {
    const result = git(["rev-list", "--parents", base + ".." + tip, "--"]);
    if (result.code !== 0) unsupported();
    for (const line of result.text.trim().split("\n")) {
      if (!line) continue;
      const [id, , merge] = line.split(" ");
      if (id === undefined || merge !== undefined) return unsupported();
      commits.add(id);
    }
  }
  for (const row of host.rows) {
    const anchor = row["head"];
    if (typeof anchor !== "string" || !commits.has(anchor)) continue;
    if (["implementation", "self-review", "select", "complete"].includes(String(row["event"])))
      unsupported();
    if (
      row["event"] === "review-round" &&
      row["implementer"] !== undefined &&
      row["implementer"] !== null &&
      row["implementer"] !== call.implementer
    )
      unsupported();
  }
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
