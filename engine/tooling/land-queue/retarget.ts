import { cascadeDescendants } from "./admission.ts";
import { GitHubError, type GitHub } from "./github.ts";
import { writeWalCas, type ActiveWal, type WalPull } from "./state.ts";
import type { Descendant, PullSnapshot } from "./types.ts";
type Retargeter = Pick<GitHub, "pull" | "retarget">;
type WriteWal = (repo: string, remote: string, wal: ActiveWal, old: string | null) => string;
type Outcome = { ok: boolean; failedPr?: number; cascaded?: Descendant[] };
type Retargeted = Outcome & { wal: ActiveWal; refSha: string };
export async function restoreRetargets(
  github: Retargeter,
  pulls: WalPull[],
  defaultBranch: string,
): Promise<void> {
  const restore = async ({ number, originalBase }: WalPull) => {
    const live = await github.pull(number);
    if (live.state === "OPEN" && live.baseRef === defaultBranch)
      await github.retarget(number, originalBase);
  };
  const results = await Promise.allSettled(pulls.filter((pull) => pull.retargeted).map(restore));
  const errors = results.flatMap((r) => (r.status === "rejected" ? [r.reason as unknown] : []));
  if (errors.length > 0) throw new AggregateError(errors, "failed to restore retargets");
}
export async function retargetBeforePush(
  input: Record<"repo" | "remote" | "defaultBranch", string> & {
    github: Retargeter;
    wal: ActiveWal;
    refSha: string | null;
    openPulls: readonly PullSnapshot[];
    writeWal?: WriteWal;
  },
): Promise<Retargeted> {
  const { github, repo, remote, defaultBranch, openPulls, writeWal = writeWalCas } = input;
  const batch = new Set(input.wal.pulls.map((pull) => pull.number));
  const heads = new Set(
    openPulls.flatMap((p) => (batch.has(p.number) && !p.isFork ? [p.headRef] : [])),
  );
  const children = openPulls
    .filter((pull) => pull.state === "OPEN" && !batch.has(pull.number) && heads.has(pull.baseRef))
    .map(({ number, headSha, baseRef: originalBase }) => {
      return { number, headSha, originalBase, retargeted: true, external: true as const };
    });
  const planned = (pull: WalPull) => ({ ...pull, retargeted: pull.originalBase !== defaultBranch });
  const pulls = [...input.wal.pulls.map(planned), ...children];
  let wal: ActiveWal = { ...input.wal, pulls, updatedAt: Date.now() };
  let refSha = writeWal(repo, remote, wal, input.refSha);
  const applied: WalPull[] = [];
  for (const pull of pulls.filter((item) => item.retargeted)) {
    try {
      await github.retarget(pull.number, defaultBranch);
      applied.push(pull);
    } catch (error) {
      const rejected = error instanceof GitHubError && error.status === 422;
      if (rejected && pull.external) {
        pull.retargeted = false;
        refSha = writeWal(repo, remote, wal, refSha);
        continue;
      }
      await restoreRetargets(github, [...applied, pull], defaultBranch);
      if (!rejected) throw error;
      wal = { ...wal, pulls: pulls.map((item) => ({ ...item, retargeted: false })) };
      refSha = writeWal(repo, remote, wal, refSha);
      const cascaded = cascadeDescendants([pull.number], openPulls, defaultBranch);
      return { ok: false, failedPr: pull.number, cascaded, wal, refSha };
    }
  }
  return { ok: true, wal, refSha };
}
export function safeBranchesToDelete(landed: PullSnapshot[], open: PullSnapshot[]): string[] {
  const targeted = new Set(open.map((pull) => pull.baseRef));
  return landed.flatMap((p) => (p.isFork || targeted.has(p.headRef) ? [] : [p.headRef]));
}
