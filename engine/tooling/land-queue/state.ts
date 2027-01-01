import { git, hasCommit, isAncestor, isSha, isShallow } from "./git-ops.ts";
import { DEFAULT_CONFIG as CONFIG } from "./types.ts";
const REF = "refs/ao-queue/state";
export type WalPull = Record<"headSha" | "originalBase", string> &
  Record<"retargeted", boolean> & { number: number; external?: true };
type Ledger = { requeueCounts: Record<string, number>; updatedAt: number };
type Batch = Record<"batchId" | "baseSha" | "candidateSha" | "tempBranch", string> &
  Record<"attempt" | "infraRetries", number> &
  Partial<Record<"validationRunId" | "notBeforeMs", number>> & {
    pulls: WalPull[];
    shadowSelection?: true;
  };
export type ActiveWal = Ledger & Batch & { version: 1 };
export type IdleWal = Ledger &
  Record<"batchId" | "baseSha" | "candidateSha" | "tempBranch", null> & { version: 1; pulls: [] };
export type Lane = 0 | 1;
export type ProbeSlot = Batch & { lane: Lane };
export type PendingBisect = { pulls: number[]; depth: number };
export type ProbingWal = Ledger & {
  version: 2;
  probes: ProbeSlot[];
  batchId?: undefined;
  pendingBisect?: PendingBisect;
};
export type QueueWal = ActiveWal | IdleWal | ProbingWal;
const isCount = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
type Sha = string | null;
type Kind = "already-landed" | "resume-batch" | "base-moved";
type Reconciled = { kind: Kind; wal: ActiveWal; retargetsToRestore?: WalPull[] };
const BRANCH = /^land\/(?!.*(?:\.\.|\.lock$|\.$))[A-Za-z0-9][\w.-]*$/u;
const isRecord = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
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
const isBatch = (batch: Batch) =>
  Array.isArray(batch.pulls) &&
  batch.pulls.every(isPull) &&
  isText(batch.batchId) &&
  /^[\w.-]+$/u.test(batch.batchId) &&
  [batch.baseSha, batch.candidateSha].every(isSha) &&
  isText(batch.tempBranch) &&
  BRANCH.test(batch.tempBranch) &&
  [batch.attempt, batch.infraRetries].every(isCount) &&
  [batch.validationRunId, batch.notBeforeMs].every(isOptionalCount) &&
  [undefined, true].includes(batch.shadowSelection);
const isIdle = (wal: IdleWal) =>
  ([wal.baseSha, wal.candidateSha, wal.tempBranch] as unknown[]).every((v) => v === null) &&
  Array.isArray(wal.pulls) &&
  (wal.pulls as unknown[]).length === 0;
const isDistinct = (values: unknown[]) => new Set(values).size === values.length;
const isSlot = (slot: ProbeSlot) =>
  isRecord(slot) && [0, 1].includes(slot.lane) && isBatch(slot) && slot.pulls.length > 0;
const isPending = (pending: PendingBisect) =>
  isRecord(pending) &&
  Array.isArray(pending.pulls) &&
  pending.pulls.length > 0 &&
  pending.pulls.every((number) => isCount(number) && number > 0) &&
  isDistinct(pending.pulls) &&
  isCount(pending.depth) &&
  pending.depth >= 1 &&
  pending.depth <= CONFIG.maxBisectDepth;
const isProbing = ({ probes, batchId, pendingBisect }: ProbingWal) =>
  (batchId as unknown) === undefined &&
  (pendingBisect === undefined || isPending(pendingBisect)) &&
  Array.isArray(probes) &&
  [1, 2].includes(probes.length) &&
  probes.every(isSlot) &&
  isDistinct(probes.map((slot) => slot.lane)) &&
  isDistinct(probes.map((slot) => slot.batchId));
const isBody = (wal: QueueWal) => {
  if (wal.version === 2) return isProbing(wal);
  if ((wal.version as unknown) !== 1) return false;
  return wal.batchId === null ? isIdle(wal) : isBatch(wal);
};
function parseWal(text: string): QueueWal {
  const wal = JSON.parse(text) as QueueWal;
  const valid =
    isRecord(wal) &&
    isCount(wal.updatedAt) &&
    isRecord(wal.requeueCounts) &&
    Object.entries(wal.requeueCounts).every(isRequeue) &&
    isBody(wal);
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
  git(repo, ["push", `--force-with-lease=${REF}:${old ?? ""}`, "--", remote, `${commit}:${REF}`]);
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
  return { kind: "base-moved", wal, retargetsToRestore: wal.pulls.filter((p) => p.retargeted) };
}
export type Own = {
  lane?: Lane | undefined;
  siblings: ProbeSlot[];
  pendingBisect?: PendingBisect | undefined;
};
type Held = { wal: ActiveWal; own: Own };
export function heldBatches(wal: QueueWal | null): Held[] {
  if (wal === null || wal.batchId === null) return [];
  if (wal.version === 1) return [{ wal, own: { siblings: [] } }];
  const { probes, requeueCounts, updatedAt, pendingBisect } = wal;
  return probes.map(({ lane, ...batch }) => ({
    wal: { version: 1, ...batch, requeueCounts, updatedAt },
    own: { lane, siblings: probes.filter((other) => other.lane !== lane), pendingBisect },
  }));
}

function withSiblings(own: Own, wal: ActiveWal | IdleWal): QueueWal {
  const { lane, siblings, pendingBisect } = own;
  const { requeueCounts, updatedAt } = wal;
  const shared = {
    version: 2 as const,
    requeueCounts,
    updatedAt,
    ...(pendingBisect === undefined ? {} : { pendingBisect }),
  };
  if (wal.batchId === null) return siblings.length === 0 ? wal : { ...shared, probes: siblings };
  if (lane === undefined) return wal;
  const { validationRunId, notBeforeMs, ...rest } = wal;
  const { batchId, baseSha, candidateSha, tempBranch, attempt, infraRetries, pulls } = rest;
  const slot: ProbeSlot = {
    lane,
    batchId,
    baseSha,
    candidateSha,
    tempBranch,
    attempt,
    infraRetries,
    pulls,
    ...(validationRunId === undefined ? {} : { validationRunId }),
    ...(notBeforeMs === undefined ? {} : { notBeforeMs }),
  };
  const probes = [...siblings, slot].toSorted((a, b) => a.lane - b.lane);
  return { ...shared, probes };
}

export type SaveBatch = (
  wal: ActiveWal | IdleWal,
  old: string | null,
) => {
  wal: QueueWal;
  refSha: string;
};
export const batchWriter =
  (repo: string, remote: string, own: Own): SaveBatch =>
  (wal, old) => {
    const next = withSiblings(own, wal);
    return { wal: next, refSha: writeWalCas(repo, remote, next, old) };
  };
