import { spawnSync } from "node:child_process";

import { admit, cascadeDescendants } from "./admission.ts";
import { DEFAULT_CONFIG, requireInt } from "./types.ts";
import type * as T from "./types.ts";

function orderUnits(admitted: readonly T.AdmittedPull[], config: T.QueueConfig) {
  const maxBatch = requireInt("maxBatch", config.maxBatch, 1);
  const urgentMaxBatch = requireInt("urgentMaxBatch", config.urgentMaxBatch, 1);
  const byNumber = new Map(admitted.map((item) => [item.pull.number, item]));
  const path = (item: T.AdmittedPull): T.AdmittedPull[] => {
    const parent = byNumber.get(item.parent ?? 0);
    return parent ? [...path(parent), item] : [item];
  };
  const since = ({ pull }: T.AdmittedPull) =>
    Number.isNaN(pull.queuedAt) ? Infinity : pull.queuedAt;
  const age = (a: T.AdmittedPull, b: T.AdmittedPull) =>
    since(a) - since(b) || a.pull.number - b.pull.number;
  const units = [...Map.groupBy(admitted, (item) => path(item)[0]).values()].map((members) => ({
    members: members.toSorted((a, b) => path(a).length - path(b).length || age(a, b)),
    urgent: members.some((item) => item.urgent),
    since: Math.min(...members.map(since)),
    number: Math.min(...members.map((item) => item.pull.number)),
  }));
  units.sort(
    (a, b) => Number(b.urgent) - Number(a.urgent) || a.since - b.since || a.number - b.number,
  );
  const limit = units.some((unit) => unit.urgent) ? urgentMaxBatch : maxBatch;
  return { units, limit };
}

export function selectBatch(
  admitted: readonly T.AdmittedPull[],
  config: T.QueueConfig = DEFAULT_CONFIG,
): T.AdmittedPull[] {
  const { units, limit } = orderUnits(admitted, config);
  const batch: T.AdmittedPull[] = [];
  for (const { members } of units) {
    if (batch.length >= limit) break;
    if (batch.length + members.length > limit) {
      if (batch.length > 0) continue;
      batch.push(...members.slice(0, limit));
      break;
    }
    batch.push(...members);
  }
  return batch;
}

type GitOptions = { tolerated?: number[]; env?: NodeJS.ProcessEnv; input?: string };

function git(repo: string, args: string[], { tolerated = [], env, input }: GitOptions = {}) {
  const result = spawnSync("git", ["--no-replace-objects", ...args], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, ...env },
    input,
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const { status } = result;
  if (status === null || (status !== 0 && !tolerated.includes(status)))
    throw new Error(`git ${args[0]} failed (${status}): ${result.error ?? result.stderr}`);
  return { status, out: result.stdout.trim(), err: result.stderr };
}

function merge(repo: string, ours: string, pull: T.PullSnapshot, date: string) {
  const args = ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z"];
  const tried = git(repo, [...args, ours, pull.headSha], { tolerated: [1] });
  const [tree = "", ...files] = tried.out.split("\0").filter(Boolean);
  if (tried.status !== 0) return { commit: undefined, files };
  const identity = ["AUTHOR", "COMMITTER"].flatMap((role): [string, string][] => [
    [`GIT_${role}_NAME`, "ao-land-queue"],
    [`GIT_${role}_EMAIL`, "ao-land-queue@users.noreply.github.com"],
    [`GIT_${role}_DATE`, date],
  ]);
  const message = `${pull.title} (#${pull.number})`;
  const commitTree = ["commit-tree", tree, "-p", ours, "-p", pull.headSha, "-m", message];
  const commit = git(repo, commitTree, { env: Object.fromEntries(identity) }).out;
  if (git(repo, ["show", "-s", "--format=%P", commit]).out !== `${ours} ${pull.headSha}`)
    throw new Error(`merge commit for #${pull.number} does not have two parents`);
  return { commit, files };
}

function headProblem(repo: string, baseSha: string, headSha: string): string | undefined {
  const object = git(repo, ["cat-file", "--batch-check"], { input: headSha });
  if (object.err !== "") throw new Error(`git cat-file failed: ${object.err}`);
  if (object.out.split(" ")[1] !== "commit") return "unmergeable-head";
  const shared = git(repo, ["merge-base", baseSha, headSha], { tolerated: [1] });
  if (shared.status === 0) return shared.out === headSha ? "already-merged-or-empty" : undefined;
  if (shared.err !== "") throw new Error(`git merge-base failed: ${shared.err}`);
  return "unrelated-histories";
}

function classifyConflict(
  item: T.AdmittedPull,
  carrier: T.BatchEntry | undefined,
  merged: ReturnType<typeof merge>,
  mergeAlone: (item: T.AdmittedPull) => ReturnType<typeof merge> | undefined,
): { conflict: T.ConflictAction; failed: "eject" | "defer" } {
  const alone = carrier ? undefined : mergeAlone(item);
  const eject = alone !== undefined && alone.commit === undefined;
  const failed = eject ? "eject" : "defer";
  const action = carrier ? "carried" : failed;
  const cause = eject ? "conflicts-with-base" : "conflicts-with-batch";
  const reason = carrier ? `carried-by-batch:#${carrier.number}` : cause;
  const files = eject ? alone.files : merged.files;
  return { conflict: { number: item.pull.number, action, reason, files }, failed };
}

export function planBatch(
  input: Record<"repo" | "baseSha", string> & {
    pulls: readonly T.PullSnapshot[];
    config?: T.QueueConfig;
  },
): T.PlannedBatch {
  const { repo, baseSha, pulls, config = DEFAULT_CONFIG } = input;
  if (!/^[0-9a-f]{40}$/u.test(baseSha)) throw new Error(`invalid base sha: ${baseSha}`);
  if (git(repo, ["rev-parse", "--is-shallow-repository"]).out !== "false")
    throw new Error("land queue planning needs full history, not a shallow clone");
  const date = git(repo, ["show", "-s", "--format=%cI", baseSha]).out;
  const ready = admit(pulls, config).admitted;
  const problems = new Map(
    ready.map(({ pull }) => [pull.number, headProblem(repo, baseSha, pull.headSha)]),
  );
  const { admitted, waiting, ejected } = admit(pulls, config, ({ number }) => problems.get(number));
  const byNumber = new Map(admitted.map((item) => [item.pull.number, item]));
  const queued = new Set([...byNumber.keys(), ...waiting.map((item) => item.number)]);
  let tipSha = baseSha;
  const entries: T.BatchEntry[] = [];
  const conflicts: T.ConflictAction[] = [];
  const none = { commit: undefined, files: [] };
  const mergeAlone = (item: T.AdmittedPull): ReturnType<typeof merge> | undefined => {
    const parent = byNumber.get(item.parent ?? 0);
    const below = parent === undefined ? baseSha : mergeAlone(parent)?.commit;
    return below === undefined ? undefined : merge(repo, below, item.pull, date);
  };
  const skipped = new Set<number>();
  const tried = new Set<number>();
  const { units, limit } = orderUnits(admitted, config);
  for (const { members } of units) {
    if (entries.length >= limit) break;
    const active = members.filter((item) => !skipped.has(item.pull.number));
    if (active.length === 0) continue;
    if (entries.length > 0 && entries.length + active.length > limit) continue;
    const candidates =
      entries.length === 0 && active.length > limit ? active.slice(0, limit) : active;
    for (const item of candidates) {
      const { number, headSha } = item.pull;
      if (skipped.has(number)) continue;
      tried.add(number);
      const carrier = entries.find(
        ({ commitSha }) => git(repo, ["merge-base", headSha, commitSha]).out === headSha,
      );
      const merged = carrier ? none : merge(repo, tipSha, item.pull, date);
      if (merged.commit !== undefined) {
        tipSha = merged.commit;
        entries.push({ number, headSha, commitSha: tipSha });
        continue;
      }
      const { conflict, failed } = classifyConflict(item, carrier, merged, mergeAlone);
      conflicts.push(conflict);
      for (const child of cascadeDescendants([number], pulls, config.defaultBranch)) {
        if (!queued.has(child.number) || skipped.has(child.number)) continue;
        skipped.add(child.number);
        const inherited = `ancestor-${conflict.action}:#${child.ancestor}`;
        conflicts.push({ number: child.number, action: failed, reason: inherited, files: [] });
      }
    }
  }
  const overCap = [...byNumber.keys()].filter((n) => !tried.has(n) && !skipped.has(n));
  const stillWaiting = waiting.filter((item) => !skipped.has(item.number));
  const mergeTipSha = tipSha;
  return {
    baseSha,
    tipSha,
    mergeTipSha,
    entries,
    conflicts,
    overCap,
    waiting: stillWaiting,
    ejected,
  };
}
