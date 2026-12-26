import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { localWorkerCap, lowerPriorityLocally } from "./local-priority.ts";

export const FORCE_ALL_PREFIXES = ["skills/", "tools/", "tests/", ".github/"] as const;
export const FALLBACK_SHARD_COUNT = 24;

const HEX_SHA_RE = /^[0-9a-f]{40}$/u;
const MERGE_GROUP_BRANCH_RE = /^gh-readonly-queue\/.+\/pr-\d+-([0-9a-f]{40})$/u;
const UNIT_SHARD_NAME_RE = /^unit \((\d+\/\d+)\)$/u;
const SHARD_SPEC_RE = /^([1-9]\d*)\/([1-9]\d*)$/u;

export type SelectorPlan = { readonly count: number; readonly shards: readonly string[] };
type MergeGroupForceReason =
  | "missing-base"
  | "diff-failed"
  | "guarded-prefix"
  | "selector-failed"
  | "pr-selector";
export type MergeGroupDecision = SelectorPlan & {
  readonly mode: "all" | "base";
  readonly reason: MergeGroupForceReason;
};
export type MergeGroupDecisionInput = {
  readonly baseSha: string | undefined;
  readonly changedPaths: readonly string[] | undefined;
  readonly runSelector: (mode: "all" | "base", baseSha?: string) => SelectorPlan | undefined;
};
export type ReplayRunInput = {
  readonly id: number;
  readonly headSha: string;
  readonly baseSha: string | undefined;
  readonly conclusion: string | null;
  readonly failedShards: readonly string[];
  readonly changedPaths: readonly string[] | undefined;
  readonly rawPlan: SelectorPlan | undefined;
  readonly allCount: number;
};
export type ReplayRunEvaluation = {
  readonly id: number;
  readonly conclusion: string | null;
  readonly totalShards: number;
  readonly rawSelectedCount: number;
  readonly guardedSelectedCount: number;
  readonly failedShards: readonly string[];
  readonly missedRaw: readonly string[];
  readonly missedGuarded: readonly string[];
  readonly guardedReason: MergeGroupForceReason;
};
type MissedShardRecord = { readonly id: number; readonly shard: string };
export type ReplaySummary = {
  readonly groupsExamined: number;
  readonly failedGroups: number;
  readonly totalFailedShards: number;
  readonly totalShardsBefore: number;
  readonly totalShardsAfterRaw: number;
  readonly totalShardsAfterGuarded: number;
  readonly savedShardsRaw: number;
  readonly savedShardsGuarded: number;
  readonly zeroShardGroupsRaw: number;
  readonly zeroShardGroupsGuarded: number;
  readonly allShardGroupsRaw: number;
  readonly allShardGroupsGuarded: number;
  readonly missedRaw: readonly MissedShardRecord[];
  readonly missedGuarded: readonly MissedShardRecord[];
};

export const isHexSha = (value: string | undefined): value is string =>
  typeof value === "string" && HEX_SHA_RE.test(value);

export const parseMergeGroupBaseSha = (branch: string): string | undefined =>
  MERGE_GROUP_BRANCH_RE.exec(branch)?.[1];

export const normalizeUnitShardName = (jobName: string): string =>
  UNIT_SHARD_NAME_RE.exec(jobName)?.[1] ?? jobName;

export function shouldForceAllMergeGroupShards(changedPaths: readonly string[]): boolean {
  return changedPaths.some((entry) => {
    const clean = entry.startsWith("./") ? entry.slice(2) : entry;
    return FORCE_ALL_PREFIXES.some((prefix) => clean.startsWith(prefix));
  });
}

export const buildAllShards = (count: number): string[] =>
  Array.from({ length: count }, (_, index) => `${String(index + 1)}/${String(count)}`);

export function parseSelectorPlan(raw: string): SelectorPlan | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const { count, shards } = parsed as Record<string, unknown>;
  if (
    typeof count !== "number" ||
    !Number.isInteger(count) ||
    count < 1 ||
    count > 256 ||
    !Array.isArray(shards)
  )
    return undefined;
  const seen = new Set<string>();
  const validated: string[] = [];
  for (const item of shards) {
    if (typeof item !== "string") return undefined;
    const match = SHARD_SPEC_RE.exec(item);
    if (!match || Number(match[2]) !== count || Number(match[1]) > count || seen.has(item))
      return undefined;
    seen.add(item);
    validated.push(item);
  }
  return { count, shards: validated };
}

export function decideMergeGroupSelection(input: MergeGroupDecisionInput): MergeGroupDecision {
  let reason: MergeGroupForceReason = "pr-selector";
  if (!isHexSha(input.baseSha)) reason = "missing-base";
  else if (input.changedPaths === undefined) reason = "diff-failed";
  else if (shouldForceAllMergeGroupShards(input.changedPaths)) reason = "guarded-prefix";

  const mode = reason === "pr-selector" ? "base" : "all";
  const plan = input.runSelector(mode, mode === "base" ? input.baseSha : undefined);
  if (plan === undefined)
    return {
      mode: "all",
      reason: "selector-failed",
      count: FALLBACK_SHARD_COUNT,
      shards: buildAllShards(FALLBACK_SHARD_COUNT),
    };
  return {
    mode,
    reason,
    count: plan.count,
    shards: mode === "all" ? buildAllShards(plan.count) : plan.shards,
  };
}

export function evaluateReplayRun(record: ReplayRunInput): ReplayRunEvaluation {
  const totalShards = record.rawPlan?.count ?? record.allCount;
  const rawShards = record.rawPlan?.shards ?? buildAllShards(totalShards);
  const guarded = decideMergeGroupSelection({
    baseSha: record.baseSha,
    changedPaths: record.changedPaths,
    runSelector: (mode) =>
      mode === "base"
        ? record.rawPlan
        : { count: totalShards, shards: buildAllShards(totalShards) },
  });
  const rawSet = new Set(rawShards);
  const guardedSet = new Set(guarded.shards);
  const failed = record.failedShards.map(normalizeUnitShardName);
  return {
    id: record.id,
    conclusion: record.conclusion,
    totalShards,
    rawSelectedCount: rawShards.length,
    guardedSelectedCount: guarded.shards.length,
    failedShards: failed,
    missedRaw: failed.filter((s) => !rawSet.has(s)),
    missedGuarded: failed.filter((s) => !guardedSet.has(s)),
    guardedReason: guarded.reason,
  };
}

export function summarizeReplay(evaluations: readonly ReplayRunEvaluation[]): ReplaySummary {
  const counts = {
    failedGroups: 0,
    totalFailedShards: 0,
    totalShardsBefore: 0,
    totalShardsAfterRaw: 0,
    totalShardsAfterGuarded: 0,
    zeroShardGroupsRaw: 0,
    zeroShardGroupsGuarded: 0,
    allShardGroupsRaw: 0,
    allShardGroupsGuarded: 0,
  };
  const missedRaw: MissedShardRecord[] = [];
  const missedGuarded: MissedShardRecord[] = [];
  for (const r of evaluations) {
    counts.totalShardsBefore += r.totalShards;
    counts.totalShardsAfterRaw += r.rawSelectedCount;
    counts.totalShardsAfterGuarded += r.guardedSelectedCount;
    counts.zeroShardGroupsRaw += Number(r.rawSelectedCount === 0);
    counts.zeroShardGroupsGuarded += Number(r.guardedSelectedCount === 0);
    counts.allShardGroupsRaw += Number(r.rawSelectedCount === r.totalShards);
    counts.allShardGroupsGuarded += Number(r.guardedSelectedCount === r.totalShards);
    counts.failedGroups += Number(r.failedShards.length > 0);
    counts.totalFailedShards += r.failedShards.length;
    missedRaw.push(...r.missedRaw.map((shard) => ({ id: r.id, shard })));
    missedGuarded.push(...r.missedGuarded.map((shard) => ({ id: r.id, shard })));
  }
  return {
    groupsExamined: evaluations.length,
    ...counts,
    savedShardsRaw: counts.totalShardsBefore - counts.totalShardsAfterRaw,
    savedShardsGuarded: counts.totalShardsBefore - counts.totalShardsAfterGuarded,
    missedRaw,
    missedGuarded,
  };
}

export function formatReplayMarkdown(
  summary: ReplaySummary,
  evaluations: readonly ReplayRunEvaluation[],
): string {
  const n = summary.groupsExamined || 1;
  const pct = (saved: number) =>
    summary.totalShardsBefore > 0 ? ((saved / summary.totalShardsBefore) * 100).toFixed(1) : "0.0";
  const lines = [
    "| Metric | Before (all shards) | Raw PR selector | Guarded `merge_group` selector |",
    "|---|---:|---:|---:|",
    `| Groups examined | ${String(summary.groupsExamined)} | ${String(summary.groupsExamined)} | ${String(summary.groupsExamined)} |`,
    `| Total unit jobs | ${String(summary.totalShardsBefore)} | ${String(summary.totalShardsAfterRaw)} | ${String(summary.totalShardsAfterGuarded)} |`,
    `| Mean unit jobs / group | ${(summary.totalShardsBefore / n).toFixed(2)} | ${(summary.totalShardsAfterRaw / n).toFixed(2)} | ${(summary.totalShardsAfterGuarded / n).toFixed(2)} |`,
    `| Unit jobs saved | 0 (0.0%) | ${String(summary.savedShardsRaw)} (${pct(summary.savedShardsRaw)}%) | ${String(summary.savedShardsGuarded)} (${pct(summary.savedShardsGuarded)}%) |`,
    `| Groups running 0 shards | 0 | ${String(summary.zeroShardGroupsRaw)} | ${String(summary.zeroShardGroupsGuarded)} |`,
    `| Groups running all shards | ${String(summary.groupsExamined)} | ${String(summary.allShardGroupsRaw)} | ${String(summary.allShardGroupsGuarded)} |`,
    `| Failed shards missed | 0 / ${String(summary.totalFailedShards)} | ${String(summary.missedRaw.length)} / ${String(summary.totalFailedShards)} | ${String(summary.missedGuarded.length)} / ${String(summary.totalFailedShards)} |`,
  ];
  const failed = evaluations.filter((row) => row.failedShards.length > 0);
  if (failed.length > 0) {
    lines.push(
      "",
      "| Run ID | Failed shard(s) | Raw selected | Guarded selected | Guarded reason | Missed (guarded) |",
      "|---:|---|---:|---:|---|---|",
      ...failed.map((r) => {
        const raw = `${String(r.rawSelectedCount)}/${String(r.totalShards)}`;
        const grd = `${String(r.guardedSelectedCount)}/${String(r.totalShards)}`;
        return `| ${String(r.id)} | ${r.failedShards.join(", ")} | ${raw} | ${grd} | ${r.guardedReason} | ${r.missedGuarded.join(", ") || "-"} |`;
      }),
    );
  }
  return lines.join("\n");
}

type RawWorkflowRun = {
  readonly id: number;
  readonly conclusion: string | null;
  readonly head_sha: string;
  readonly head_branch: string;
};
type FailedJobsRecord = { readonly id: number; readonly failed_units?: readonly string[] };

function runAsync(command: string, args: readonly string[], cwd: string): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const [out, err]: [Buffer[], Buffer[]] = [[], []];
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    child.on("error", fail);
    child.on("close", (code) =>
      code === 0
        ? done(Buffer.concat(out).toString("utf8"))
        : fail(new Error(`${command} exited ${String(code)}: ${Buffer.concat(err).toString()}`)),
    );
  });
}

async function replayOneInClone(
  dir: string,
  run: RawWorkflowRun,
  failedShards: readonly string[],
): Promise<ReplayRunInput> {
  const baseSha = parseMergeGroupBaseSha(run.head_branch);
  await runAsync("git", ["checkout", "--quiet", "--force", "--detach", run.head_sha], dir);
  await runAsync("git", ["clean", "-fdx", "--quiet"], dir);
  let changedPaths: string[] | undefined;
  let rawPlan: SelectorPlan | undefined;
  if (isHexSha(baseSha)) {
    try {
      const mb = (await runAsync("git", ["merge-base", "--", baseSha, "HEAD"], dir)).trim();
      const diff = await runAsync(
        "git",
        ["diff", "--name-only", "--no-renames", "-z", mb, "HEAD"],
        dir,
      );
      changedPaths = diff.split("\0").filter(Boolean);
      const sel = await runAsync(
        "python3",
        ["-I", "tools/repo.py", "unit-shards", "--base", baseSha, "--with-ruff"],
        dir,
      );
      rawPlan = parseSelectorPlan(sel);
    } catch {
      rawPlan = undefined;
    }
  }
  const allCount = rawPlan?.count ?? FALLBACK_SHARD_COUNT;
  const { id, head_sha: headSha, conclusion } = run;
  return { id, headSha, baseSha, conclusion, failedShards, changedPaths, rawPlan, allCount };
}

const readNdjson = <T>(p: string): T[] =>
  readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as T);
const argVal = (argv: readonly string[], flag: string): string | undefined =>
  argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined;

async function main(argv: readonly string[]): Promise<void> {
  lowerPriorityLocally();
  const inputPath = argVal(argv, "--input");
  const [runsPath, cloneSrc] = [argVal(argv, "--runs"), argVal(argv, "--clone")];
  let records: ReplayRunInput[];
  if (inputPath !== undefined) {
    records = readNdjson<ReplayRunInput>(inputPath);
  } else if (runsPath !== undefined && cloneSrc !== undefined) {
    const runs = readNdjson<RawWorkflowRun>(runsPath);
    const failedPath = argVal(argv, "--failed-jobs");
    const failedMap = new Map(
      failedPath !== undefined
        ? readNdjson<FailedJobsRecord>(failedPath).map((x) => [x.id, x.failed_units ?? []])
        : [],
    );
    const workRoot = mkdtempSync(join(tmpdir(), "ao-mg-replay-"));
    const results = Array.from<ReplayRunInput | undefined>({ length: runs.length });
    try {
      const workers = argVal(argv, "--workers");
      const count = localWorkerCap(
        4,
        workers === undefined ? undefined : Math.max(1, Number(workers)),
      );
      const clones = Array.from({ length: count }, (_, i) => {
        const dir = join(workRoot, `w${String(i)}`);
        execFileSync("git", ["clone", "--quiet", "--shared", resolve(cloneSrc), dir]);
        return dir;
      });
      let [cursor, done] = [0, 0];
      await Promise.all(
        clones.map(async (dir) => {
          while (cursor < runs.length) {
            const i = cursor++;
            const run = runs[i];
            if (!run) break;
            results[i] = await replayOneInClone(dir, run, failedMap.get(run.id) ?? []);
            if (++done % 100 === 0 || done === runs.length)
              console.error(`replayed ${String(done)}/${String(runs.length)}`);
          }
        }),
      );
    } finally {
      rmSync(workRoot, { recursive: true, force: true });
    }
    records = results.filter((x): x is ReplayRunInput => x !== undefined);
    const outPath = argVal(argv, "--out");
    if (outPath !== undefined)
      writeFileSync(outPath, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`);
  } else {
    console.error("Usage: --input <replay.ndjson> | --runs <runs.ndjson> --clone <dir>");
    process.exitCode = 2;
    return;
  }
  const evals = records.map(evaluateReplayRun);
  console.log(formatReplayMarkdown(summarizeReplay(evals), evals));
}

if (import.meta.main) {
  await main(process.argv.slice(2));
}
