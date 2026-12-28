import { git, hasCommit, isAncestor, isSha, isShallow } from "./git-ops.ts";
const REF = "refs/ao-queue/state";
export type WalPull = Record<"headSha" | "originalBase", string> &
  Record<"retargeted", boolean> & { number: number; external?: true };
type Ledger = { version: 1; requeueCounts: Record<string, number>; updatedAt: number };
export type ActiveWal = Ledger &
  Record<"batchId" | "baseSha" | "candidateSha" | "tempBranch", string> &
  Record<"attempt" | "infraRetries", number> &
  Partial<Record<"validationRunId" | "notBeforeMs", number>> & { pulls: WalPull[] };
export type IdleWal = Ledger &
  Record<"batchId" | "baseSha" | "candidateSha" | "tempBranch", null> & { pulls: [] };
export type QueueWal = ActiveWal | IdleWal;
const isCount = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
type Sha = string | null;
type Kind = "already-landed" | "resume-batch" | "base-moved";
type Reconciled = { kind: Kind; wal: ActiveWal; retargetsToRestore?: WalPull[] };
const BRANCH = /^land\/(?!.*(?:\.\.|\.lock$|\.$))[A-Za-z0-9][\w.-]*$/u;
const isRecord = (value: unknown) =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown) => typeof value === "string" && value !== "";
const isOptionalCount = (value: unknown) => value === undefined || isCount(value);
const isPull = (pull: WalPull) =>
  isRecord(pull) &&
  isCount(pull.number) &&
  pull.number > 0 &&
  isSha(pull.headSha) &&
  isText(pull.originalBase) &&
  typeof pull.retargeted === "boolean" &&
  [undefined, true].includes(pull.external);
const isRequeue = ([key, count]: [string, unknown]) =>
  /^[1-9]\d*:[0-9a-f]{40}$/u.test(key) && isCount(count);
const isBatch = (wal: QueueWal) =>
  wal.batchId === null
    ? ([wal.baseSha, wal.candidateSha, wal.tempBranch] as unknown[]).every((v) => v === null) &&
      !wal.pulls.length
    : isText(wal.batchId) &&
      /^[\w.-]+$/u.test(wal.batchId) &&
      [wal.baseSha, wal.candidateSha].every(isSha) &&
      isText(wal.tempBranch) &&
      BRANCH.test(wal.tempBranch) &&
      [wal.attempt, wal.infraRetries].every(isCount) &&
      [wal.validationRunId, wal.notBeforeMs].every(isOptionalCount);
function parseWal(text: string): QueueWal {
  const wal = JSON.parse(text) as QueueWal;
  const valid =
    isRecord(wal) &&
    (wal.version as unknown) === 1 &&
    isCount(wal.updatedAt) &&
    isRecord(wal.requeueCounts) &&
    Object.entries(wal.requeueCounts).every(isRequeue) &&
    Array.isArray(wal.pulls) &&
    wal.pulls.every(isPull) &&
    isBatch(wal);
  if (!valid) throw new Error(`invalid ${REF} state.json`);
  return wal;
}
export function idleWal({ requeueCounts }: QueueWal): IdleWal {
  const none = { batchId: null, baseSha: null, candidateSha: null, tempBranch: null };
  return { version: 1, ...none, pulls: [], requeueCounts, updatedAt: Date.now() };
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
  if (isShallow(repo)) throw new Error("shallow repository: cannot reconcile the WAL");
  if (!hasCommit(repo, baseTipSha)) throw new Error(`base tip ${baseTipSha} is not fetched`);
  if (hasCommit(repo, wal.candidateSha) && isAncestor(repo, wal.candidateSha, baseTipSha))
    return { kind: "already-landed", wal };
  if (baseTipSha === wal.baseSha) return { kind: "resume-batch", wal };
  const retargetsToRestore = wal.pulls.filter((pull) => pull.retargeted);
  return { kind: "base-moved", wal, retargetsToRestore };
}
