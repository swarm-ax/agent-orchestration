import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { admit, cascadeDescendants } from "./admission.ts";
import { CandidateDefect, candidateSourceHash } from "./engine-publication.ts";
import { DEFAULT_CONFIG, requireInt } from "./types.ts";
import type * as T from "./types.ts";

function orderUnits(
  admitted: readonly T.AdmittedPull[],
  config: T.QueueConfig,
  isolateUrgent = true,
) {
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
  const hasUrgent = admitted.some((item) => item.urgent);
  const urgentActive = isolateUrgent && hasUrgent;
  const eligible = urgentActive
    ? new Set(admitted.filter((item) => item.urgent).flatMap((item) => path(item)))
    : new Set(admitted);
  const active = admitted.filter((item) => eligible.has(item));
  const units = [...Map.groupBy(active, (item) => path(item)[0]).values()].map((members) => ({
    members: members.toSorted((a, b) => path(a).length - path(b).length || age(a, b)),
    urgent: members.some((item) => item.urgent),
    since: Math.min(...members.map(since)),
    number: Math.min(...members.map((item) => item.pull.number)),
  }));
  units.sort(
    (a, b) => Number(b.urgent) - Number(a.urgent) || a.since - b.since || a.number - b.number,
  );
  const limit = hasUrgent ? urgentMaxBatch : maxBatch;
  return { units, limit, eligible, urgentActive };
}

export function selectBatch(
  admitted: readonly T.AdmittedPull[],
  config: T.QueueConfig = DEFAULT_CONFIG,
  options: { isolateUrgent?: boolean } = {},
): T.AdmittedPull[] {
  const { units, limit } = orderUnits(admitted, config, options.isolateUrgent ?? true);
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

function merge(
  repo: string,
  ours: string,
  pull: T.PullSnapshot,
  date: string,
  sealEnabled = false,
) {
  const args = ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z"];
  const tried = git(repo, [...args, ours, pull.headSha], { tolerated: [1] });
  const [tree = "", ...files] = tried.out.split("\0").filter(Boolean);
  if (tried.status !== 0) return { commit: undefined, files, invalidMarker: false };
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
  const invalid = sealEnabled ? invalidMarkerChanges(repo, ours, commit) : [];
  return invalid.length === 0
    ? { commit, files, invalidMarker: false }
    : { commit: undefined, files: invalid, invalidMarker: true };
}

const MARKERS = "skills/agent-orchestration/engine-changes";
const INPUTS = [
  "engine",
  ".nvmrc",
  ...["native-engine", "engine-build", "engine-publish", "engine-release"].map(
    (name) => `.github/workflows/${name}.yml`,
  ),
];
const EMPTY = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

function markerRecords(repo: string, commit: string) {
  const { out } = git(repo, ["ls-tree", "-r", "-z", commit, "--", MARKERS]);
  return out
    .split("\0")
    .filter(Boolean)
    .map((record) => {
      const tab = record.indexOf("\t");
      const path = record.slice(tab + 1);
      const name = path.slice(MARKERS.length + 1);
      const valid =
        path.startsWith(`${MARKERS}/`) &&
        /^[0-9a-f]{12,64}$/u.test(name) &&
        record.slice(0, tab) === `100644 blob ${EMPTY}`;
      return { path, valid };
    });
}

function invalidMarkerChanges(repo: string, parent: string, commit: string): string[] {
  const { out } = git(repo, [
    "diff",
    "--no-renames",
    "--diff-filter=AMT",
    "--name-only",
    "-z",
    parent,
    commit,
    "--",
    MARKERS,
  ]);
  if (out === "") return [];
  const changed = new Set(out.split("\0"));
  return markerRecords(repo, commit)
    .filter(({ path, valid }) => !valid && changed.has(path))
    .map(({ path }) => path);
}

function seal(
  repo: string,
  entries: T.BatchEntry[],
  mergeTip: string,
  date: string,
  notes: string[],
): string {
  const touches = entries.some(
    ({ commitSha }) =>
      git(repo, ["diff", "--name-only", `${commitSha}^1`, commitSha, "--", ...INPUTS]).out !== "",
  );
  if (!touches) return mergeTip;
  const records = markerRecords(repo, mergeTip);
  const invalid = records.find(({ valid }) => !valid);
  if (invalid !== undefined) {
    notes.push(
      `Seal skipped for existing invalid marker ${JSON.stringify(invalid.path)}.\naction: remove or correct that path in a PR.`,
    );
    return mergeTip;
  }
  let hash: string;
  try {
    hash = candidateSourceHash(repo, mergeTip);
  } catch (error) {
    const action =
      error instanceof CandidateDefect
        ? "fix the reported source in the affected PR and requeue it."
        : "run pnpm -C engine install --frozen-lockfile --ignore-scripts and check the error before retrying with sealing.";
    notes.push(
      `Seal skipped for ${entries.map(({ number }) => `#${number}`).join(", ")}: ${String(error)}\naction: ${action}`,
    );
    return mergeTip;
  }
  const expected = `${MARKERS}/${hash}`;
  const paths = records.map(({ path }) => path);
  if (paths.length === 1 && paths[0] === expected) return mergeTip;
  const dir = mkdtempSync(join(tmpdir(), "ao-seal-"));
  const env: NodeJS.ProcessEnv = { GIT_INDEX_FILE: join(dir, "index") };
  for (const role of ["AUTHOR", "COMMITTER"]) {
    env[`GIT_${role}_NAME`] = "ao-land-queue";
    env[`GIT_${role}_EMAIL`] = "ao-land-queue@users.noreply.github.com";
    env[`GIT_${role}_DATE`] = date;
  }
  try {
    git(repo, ["read-tree", mergeTip], { env });
    if (paths.length) git(repo, ["update-index", "--force-remove", "--", ...paths], { env });
    git(repo, ["hash-object", "-w", "--stdin"], { env, input: "" });
    git(repo, ["update-index", "--add", "--cacheinfo", `100644,${EMPTY},${expected}`], { env });
    const tree = git(repo, ["write-tree"], { env }).out;
    return git(repo, ["commit-tree", tree, "-p", mergeTip, "-m", "Seal engine changes"], { env })
      .out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
  if (merged.invalidMarker) {
    return {
      conflict: {
        number: item.pull.number,
        action: "eject",
        reason:
          "invalid engine marker. action: remove the listed files or replace them with empty regular hash markers",
        files: merged.files,
      },
      failed: "eject",
    };
  }
  const alone = carrier ? undefined : mergeAlone(item);
  const eject = alone !== undefined && alone.commit === undefined;
  const failed = eject ? "eject" : "defer";
  const action = carrier ? "carried" : failed;
  const cause = eject ? "conflicts-with-base" : "conflicts-with-batch";
  const reason = carrier ? `carried-by-batch:#${carrier.number}` : cause;
  const files = eject ? alone.files : merged.files;
  return { conflict: { number: item.pull.number, action, reason, files }, failed };
}

function splitUnbatched(
  byNumber: ReadonlyMap<number, T.AdmittedPull>,
  tried: ReadonlySet<number>,
  skipped: ReadonlySet<number>,
  eligible: ReadonlySet<T.AdmittedPull>,
  urgentActive: boolean,
) {
  const isEligible = (n: number) => {
    const item = byNumber.get(n);
    return !urgentActive || (item !== undefined && eligible.has(item));
  };
  const keys = [...byNumber.keys()];
  const deferredByUrgent = urgentActive
    ? keys.filter((n) => !skipped.has(n) && !isEligible(n))
    : [];
  const overCap = keys.filter((n) => !tried.has(n) && !skipped.has(n) && isEligible(n));
  return { deferredByUrgent, overCap };
}

export function planBatch(
  input: Record<"repo" | "baseSha", string> & {
    pulls: readonly T.PullSnapshot[];
    config?: T.QueueConfig;
    sealEnabled?: boolean;
    isolateUrgent?: boolean;
  },
): T.PlannedBatch {
  const { repo, baseSha, pulls, config = DEFAULT_CONFIG, sealEnabled = false } = input;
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
  const none = { commit: undefined, files: [], invalidMarker: false };
  const mergeAlone = (item: T.AdmittedPull): ReturnType<typeof merge> | undefined => {
    const parent = byNumber.get(item.parent ?? 0);
    const below = parent === undefined ? baseSha : mergeAlone(parent)?.commit;
    return below === undefined ? undefined : merge(repo, below, item.pull, date);
  };
  const skipped = new Set<number>();
  const tried = new Set<number>();
  const { units, limit, eligible, urgentActive } = orderUnits(
    admitted,
    config,
    input.isolateUrgent,
  );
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
      const merged = carrier ? none : merge(repo, tipSha, item.pull, date, sealEnabled);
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
  const { deferredByUrgent, overCap } = splitUnbatched(
    byNumber,
    tried,
    skipped,
    eligible,
    urgentActive,
  );
  const stillWaiting = waiting.filter((item) => !skipped.has(item.number));
  const mergeTipSha = tipSha;
  const notes: string[] = [];
  if (sealEnabled) tipSha = seal(repo, entries, mergeTipSha, date, notes);
  return {
    baseSha,
    tipSha,
    mergeTipSha,
    entries,
    conflicts,
    notes,
    overCap,
    deferredByUrgent,
    waiting: stillWaiting,
    ejected,
  };
}
