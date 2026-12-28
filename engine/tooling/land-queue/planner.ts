import { spawnSync } from "node:child_process";

import { admit, cascadeDescendants, ejectDescendants } from "./admission.ts";
import { DEFAULT_CONFIG } from "./types.ts";
import type * as T from "./types.ts";

export function selectBatch(
  admitted: readonly T.AdmittedPull[],
  config: T.QueueConfig = DEFAULT_CONFIG,
): T.AdmittedPull[] {
  const byNumber = new Map(admitted.map((item) => [item.pull.number, item]));
  const parentOf = (item: T.AdmittedPull) => byNumber.get(item.parent ?? 0);
  const urgent = new Set<T.AdmittedPull>();
  for (const item of admitted.filter((candidate) => candidate.urgent))
    for (let next = item; !urgent.has(next); next = parentOf(next) ?? next) urgent.add(next);
  const rootOf = (item: T.AdmittedPull): T.AdmittedPull => {
    const parent = parentOf(item);
    return parent && urgent.has(parent) === urgent.has(item) ? rootOf(parent) : item;
  };
  const depth = (item: T.AdmittedPull | undefined): number =>
    item ? 1 + depth(parentOf(item)) : 0;
  const fifo = admitted.toSorted(
    (a, b) =>
      Number(urgent.has(b)) - Number(urgent.has(a)) ||
      a.pull.queuedAt - b.pull.queuedAt ||
      a.pull.number - b.pull.number,
  );
  const limit = urgent.size > 0 ? config.urgentMaxBatch : config.maxBatch;
  const batch: T.AdmittedPull[] = [];
  for (const members of Map.groupBy(fifo, rootOf).values()) {
    const unit = members.toSorted((a, b) => depth(a) - depth(b));
    if (batch.length + unit.length > limit) {
      if (batch.length === 0) batch.push(...unit.slice(0, limit));
      break;
    }
    batch.push(...unit);
  }
  return batch;
}

function git(repo: string, args: string[], tolerated: number[] = [], env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync("git", ["--no-replace-objects", ...args], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const { status } = result;
  if (status === null || (status !== 0 && !tolerated.includes(status)))
    throw new Error(`git ${args[0]} failed (${status}): ${result.error ?? result.stderr}`);
  return { status, out: result.stdout.trim() };
}

function merge(repo: string, ours: string, pull: T.PullSnapshot, date: string) {
  const args = ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z"];
  const tried = git(repo, [...args, ours, pull.headSha], [1]);
  const [tree = "", ...files] = tried.out.split("\0").filter(Boolean);
  if (tried.status !== 0) return { commit: undefined, files };
  const identity = ["AUTHOR", "COMMITTER"].flatMap((role): [string, string][] => [
    [`GIT_${role}_NAME`, "ao-land-queue"],
    [`GIT_${role}_EMAIL`, "ao-land-queue@users.noreply.github.com"],
    [`GIT_${role}_DATE`, date],
  ]);
  const message = `${pull.title} (#${pull.number})`;
  const commit = ["commit-tree", tree, "-p", ours, "-p", pull.headSha, "-m", message];
  return { commit: git(repo, commit, [], Object.fromEntries(identity)).out, files };
}

function ejectUnmergeable(
  repo: string,
  baseSha: string,
  admission: T.AdmissionResult,
  pulls: readonly T.PullSnapshot[],
  defaultBranch: string,
): void {
  if (git(repo, ["rev-parse", "--is-shallow-repository"]).out !== "false")
    throw new Error("land queue planning needs full history, not a shallow clone");
  const failed = admission.admitted.flatMap(({ pull }) => {
    const { status } = git(repo, ["merge-base", baseSha, pull.headSha], [1, 128]);
    const reason = status === 1 ? "unrelated-histories" : "unmergeable-head";
    return status === 0 ? [] : [{ number: pull.number, reason }];
  });
  const gone = new Set(failed.map((item) => item.number));
  admission.admitted = admission.admitted.filter((item) => !gone.has(item.pull.number));
  admission.ejected.push(...failed);
  ejectDescendants(admission, failed, pulls, defaultBranch);
}

export function planBatch(
  input: Record<"repo" | "baseSha", string> & {
    pulls: readonly T.PullSnapshot[];
    config?: T.QueueConfig;
  },
): T.PlannedBatch {
  const { repo, baseSha, pulls, config = DEFAULT_CONFIG } = input;
  if (!/^[0-9a-f]{40}$/u.test(baseSha)) throw new Error(`invalid base sha: ${baseSha}`);
  const date = git(repo, ["show", "-s", "--format=%cI", baseSha]).out;
  const admission = admit(pulls, config);
  ejectUnmergeable(repo, baseSha, admission, pulls, config.defaultBranch);
  const { admitted, waiting, ejected } = admission;
  const byNumber = new Map(admitted.map((item) => [item.pull.number, item]));
  const queued = new Set([...byNumber.keys(), ...waiting.map((item) => item.number)]);
  let tipSha = baseSha;
  const entries: T.BatchEntry[] = [];
  const conflicts: T.ConflictAction[] = [];
  const withoutBatch = (item: T.AdmittedPull): string | undefined => {
    const parent = byNumber.get(item.parent ?? 0);
    if (parent === undefined) return baseSha;
    const below = withoutBatch(parent);
    return below === undefined ? undefined : merge(repo, below, parent.pull, date).commit;
  };
  const skipped = new Set<number>();
  const selected = selectBatch(admitted, config);
  for (const item of selected) {
    const { number, headSha } = item.pull;
    if (skipped.has(number)) continue;
    const merged = merge(repo, tipSha, item.pull, date);
    if (merged.commit !== undefined) {
      tipSha = merged.commit;
      entries.push({ number, headSha, commitSha: tipSha });
      continue;
    }
    const below = withoutBatch(item);
    const alone = below === undefined ? undefined : merge(repo, below, item.pull, date);
    const eject = alone !== undefined && alone.commit === undefined;
    const action = eject ? "eject" : "defer";
    const reason = eject ? "conflicts-with-base" : "conflicts-with-batch";
    conflicts.push({ number, action, reason, files: eject ? alone.files : merged.files });
    for (const child of cascadeDescendants([number], pulls, config.defaultBranch)) {
      if (!queued.has(child.number) || skipped.has(child.number)) continue;
      skipped.add(child.number);
      const cause = `ancestor-${action}:#${child.ancestor}`;
      conflicts.push({ number: child.number, action, reason: cause, files: [] });
    }
  }
  const taken = new Set(selected.map((item) => item.pull.number));
  const overCap = [...byNumber.keys()].filter((n) => !taken.has(n) && !skipped.has(n));
  const stillWaiting = waiting.filter((item) => !skipped.has(item.number));
  return { baseSha, tipSha, entries, conflicts, overCap, waiting: stillWaiting, ejected };
}
