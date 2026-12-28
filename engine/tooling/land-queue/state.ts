import { git, hasCommit, isAncestor } from "./git-ops.ts";
const REF = "refs/ao-queue/state";
export type WalPull = Record<"headSha" | "originalBase", string> &
  Record<"retargeted", boolean> & { number: number; external?: true };
type Ledger = { version: 1; requeueCounts: Record<string, number>; updatedAt: number };
export type ActiveWal = Ledger &
  Record<"batchId" | "baseSha" | "candidateSha" | "tempBranch", string> &
  Record<"attempt" | "infraRetries", number> &
  Partial<Record<"validationRunId" | "notBeforeMs", number>> & { pulls: WalPull[] };
export type IdleWal = Ledger & { batchId: null };
export type QueueWal = ActiveWal | IdleWal;
const isSha = (value: unknown) => typeof value === "string" && /^[0-9a-f]{40}$/u.test(value);
const isCount = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
type Sha = string | null;
type Kind = "already-landed" | "resume-batch" | "base-moved";
type Reconciled = { kind: Kind; wal: ActiveWal; retargetsToRestore?: WalPull[] };
function parseWal(text: string): QueueWal {
  const wal = JSON.parse(text) as QueueWal;
  const counts = [wal.updatedAt, ...Object.values(wal.requeueCounts)];
  const ledger = (wal.version as unknown) === 1 && counts.every(isCount);
  if (ledger && wal.batchId === null && !("pulls" in wal)) return wal;
  const valid =
    ledger &&
    typeof wal.batchId === "string" &&
    [wal.baseSha, wal.candidateSha].every(isSha) &&
    /^land\/[\w.-]+$/u.test(wal.tempBranch) &&
    [wal.attempt, wal.infraRetries].every(isCount) &&
    [wal.validationRunId ?? 0, wal.notBeforeMs ?? 0].every(isCount) &&
    wal.pulls.every(
      ({ number, headSha, originalBase, retargeted }) =>
        isCount(number) && isSha(headSha) && originalBase !== "" && typeof retargeted === "boolean",
    );
  if (!valid) throw new Error(`invalid ${REF} state.json`);
  return wal;
}
export function idleWal({ requeueCounts }: QueueWal): IdleWal {
  return { version: 1, batchId: null, requeueCounts, updatedAt: Date.now() };
}
export function readWal(repo: string, remote: string): { wal: QueueWal | null; refSha: Sha } {
  if (git(repo, ["ls-remote", "--", remote, REF]) === "") return { wal: null, refSha: null };
  git(repo, ["fetch", "--no-tags", "--", remote, `+${REF}:${REF}`]);
  const refSha = git(repo, ["rev-parse", "--verify", REF]);
  return { wal: parseWal(git(repo, ["cat-file", "blob", `${refSha}:state.json`])), refSha };
}
export function writeWalCas(repo: string, remote: string, wal: QueueWal, old: Sha): string {
  const input = JSON.stringify(wal);
  parseWal(input);
  const blob = git(repo, ["hash-object", "-w", "--stdin"], input);
  const tree = git(repo, ["mktree"], `100644 blob ${blob}\tstate.json\n`);
  const who = ["user.name=ao-land-queue", "user.email=ao-land-queue@users.noreply.github.com"];
  const args = ["commit-tree", "--no-gpg-sign", tree, "-m", "ao-land-queue state"];
  const commit = git(repo, [...who.flatMap((entry) => ["-c", entry]), ...args]);
  const lease = `--force-with-lease=${REF}:${old ?? ""}`;
  git(repo, ["push", lease, "--", remote, `${commit}:${REF}`]);
  return commit;
}
export function clearWalCas(repo: string, remote: string, expected: string): void {
  if (!isSha(expected)) throw new Error(`invalid expected ${REF} sha`);
  git(repo, ["push", `--force-with-lease=${REF}:${expected}`, "--", remote, `:${REF}`]);
}
export function reconcileWal(repo: string, baseTipSha: string, wal: ActiveWal): Reconciled {
  if (!hasCommit(repo, baseTipSha)) throw new Error(`base tip ${baseTipSha} is not fetched`);
  if (hasCommit(repo, wal.candidateSha) && isAncestor(repo, wal.candidateSha, baseTipSha))
    return { kind: "already-landed", wal };
  if (baseTipSha === wal.baseSha) return { kind: "resume-batch", wal };
  const retargetsToRestore = wal.pulls.filter((pull) => pull.retargeted);
  return { kind: "base-moved", wal, retargetsToRestore };
}
