import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

import { findSiblingFragmentDir } from "./hotspot-advisory.ts";

export type HotspotEntry = {
  path: string;
  touches: number;
  distinctPRs: number;
  addedLines: number;
  deletedLines: number;
  addRatio: number;
  appendHeavy: boolean;
  fragmentDir: string | null;
};

export type HotspotReport = {
  ref: string;
  newestTimestamp: number;
  cutoffTimestamp: number;
  intervalHours: number;
  commitsScanned: number;
  commitsInWindow: number;
  minTouches: number;
  hotspots: HotspotEntry[];
};

export type AnalyzeHotspotsOptions = {
  ref?: string | undefined;
  limit?: number | undefined;
  intervalHours?: number | undefined;
  minTouches?: number | undefined;
};

type ParsedCommit = {
  sha: string;
  parent2: string | undefined;
  ct: number;
  at: number;
  subject: string;
  files: Array<{ path: string; added: number; deleted: number }>;
};

type FileStats = {
  touches: number;
  prs: Set<string>;
  addedLines: number;
  deletedLines: number;
};

const DEFAULT_REFS = ["refs/remotes/origin/main", "refs/heads/main", "HEAD"] as const;
const DEFAULT_LIMIT = 200;
const DEFAULT_INTERVAL_HOURS = 48;
const DEFAULT_MIN_TOUCHES = 4;

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "",
};

const cmpAscii = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function runGit(repoRoot: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: repoRoot,
    env: GIT_ENV,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

class InvalidRefError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidRefError";
  }
}

function resolveCommitSha(repoRoot: string, ref: string): string | null {
  if (ref.length === 0 || ref.startsWith("-")) return null;
  try {
    const sha = runGit(repoRoot, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${ref}^{commit}`,
    ]).trim();
    return /^[0-9a-f]{40,64}$/u.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

function resolveRef(repoRoot: string, explicitRef?: string): { ref: string; commitSha: string } {
  if (explicitRef !== undefined) {
    const commitSha = resolveCommitSha(repoRoot, explicitRef);
    if (commitSha === null) {
      throw new InvalidRefError(`Invalid or unresolvable ref: ${explicitRef}`);
    }
    return { ref: explicitRef, commitSha };
  }
  for (const candidate of DEFAULT_REFS) {
    const commitSha = resolveCommitSha(repoRoot, candidate);
    if (commitSha !== null) return { ref: candidate, commitSha };
  }
  throw new InvalidRefError("Could not resolve a default ref (origin/main, main, or HEAD)");
}

function parseNumstatRecords(raw: string): Array<{ path: string; added: number; deleted: number }> {
  const files: Array<{ path: string; added: number; deleted: number }> = [];
  for (const rawToken of raw.split("\0")) {
    const token = rawToken.replace(/^\r?\n/u, "");
    if (token.length === 0) continue;
    const firstTab = token.indexOf("\t");
    if (firstTab < 0) continue;
    const secondTab = token.indexOf("\t", firstTab + 1);
    if (secondTab < 0) continue;
    const addedRaw = token.slice(0, firstTab);
    const deletedRaw = token.slice(firstTab + 1, secondTab);
    const path = token.slice(secondTab + 1);
    if (path.length === 0) continue;
    const added = /^\d+$/u.test(addedRaw) ? Number(addedRaw) : 0;
    const deleted = /^\d+$/u.test(deletedRaw) ? Number(deletedRaw) : 0;
    files.push({ path, added, deleted });
  }
  return files;
}

function parseGitLog(output: string): ParsedCommit[] {
  const commits: ParsedCommit[] = [];
  for (const record of output.split("\x1e")) {
    if (record.length === 0) continue;
    const headerEnd = record.indexOf("\0");
    const header = headerEnd >= 0 ? record.slice(0, headerEnd) : record;
    const rest = headerEnd >= 0 ? record.slice(headerEnd + 1) : "";
    const parts = header.split("\x1f");
    if (parts.length < 5) continue;
    const sha = (parts[0] ?? "").trim();
    if (sha.length === 0) continue;
    const parents = (parts[1] ?? "").trim().split(/\s+/u).filter(Boolean);
    const ct = Number(parts[2] ?? "0");
    const at = Number(parts[3] ?? "0");
    const subject = parts.slice(4).join("\x1f").trim();
    commits.push({
      sha,
      parent2: parents.length >= 2 ? parents[1] : undefined,
      ct: Number.isFinite(ct) ? ct : 0,
      at: Number.isFinite(at) ? at : 0,
      subject,
      files: parseNumstatRecords(rest),
    });
  }
  return commits;
}

function fetchParent2Timestamps(repoRoot: string, commits: ParsedCommit[]): Map<string, number> {
  const parent2Shas = [
    ...new Set(commits.flatMap((c) => (c.parent2 !== undefined ? [c.parent2] : []))),
  ];
  const timestamps = new Map<string, number>();
  if (parent2Shas.length === 0) return timestamps;
  const output = runGit(repoRoot, ["show", "-s", "--format=%H%x09%ct", ...parent2Shas]);
  for (const line of output.split(/\r?\n/u)) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const sha = line.slice(0, tab).trim();
    const ct = Number(line.slice(tab + 1).trim());
    if (sha.length > 0 && Number.isFinite(ct)) {
      timestamps.set(sha, ct);
    }
  }
  return timestamps;
}

function extractPrKey(commit: ParsedCommit): string {
  const matches = [...commit.subject.matchAll(/\(#(\d+)\)/gu)];
  const last = matches.at(-1);
  return last?.[1] !== undefined ? `#${last[1]}` : commit.sha;
}

export function analyzeHotspots(
  repoRoot: string,
  options: AnalyzeHotspotsOptions = {},
): HotspotReport {
  const { ref, commitSha } = resolveRef(repoRoot, options.ref);
  const limit = options.limit ?? DEFAULT_LIMIT;
  const intervalHours = options.intervalHours ?? DEFAULT_INTERVAL_HOURS;
  const minTouches = options.minTouches ?? DEFAULT_MIN_TOUCHES;
  const logOutput = runGit(repoRoot, [
    "log",
    "--first-parent",
    "--diff-merges=first-parent",
    "--no-renames",
    "--numstat",
    "-z",
    `-n${limit}`,
    "--format=%x1e%H%x1f%P%x1f%ct%x1f%at%x1f%s%x00",
    "--end-of-options",
    commitSha,
    "--",
  ]);
  const commits = parseGitLog(logOutput);
  if (commits.length === 0) {
    return {
      ref,
      newestTimestamp: 0,
      cutoffTimestamp: 0,
      intervalHours,
      commitsScanned: 0,
      commitsInWindow: 0,
      minTouches,
      hotspots: [],
    };
  }
  const parent2Timestamps = fetchParent2Timestamps(repoRoot, commits);
  const timed = commits.map((commit) => {
    const parent2Ct =
      commit.parent2 !== undefined ? (parent2Timestamps.get(commit.parent2) ?? 0) : 0;
    const baseCt = commit.ct > 0 ? commit.ct : commit.at;
    return { commit, effectiveTs: Math.max(baseCt, parent2Ct) };
  });
  let newestTimestamp = 0;
  for (const item of timed) {
    if (item.effectiveTs > newestTimestamp) newestTimestamp = item.effectiveTs;
  }
  const cutoffTimestamp = newestTimestamp - intervalHours * 3600;
  const inWindow = timed.filter((item) => item.effectiveTs >= cutoffTimestamp);
  const statsByPath = new Map<string, FileStats>();
  for (const { commit } of inWindow) {
    const prKey = extractPrKey(commit);
    const seenInCommit = new Set<string>();
    for (const file of commit.files) {
      let stats = statsByPath.get(file.path);
      if (stats === undefined) {
        stats = { touches: 0, prs: new Set(), addedLines: 0, deletedLines: 0 };
        statsByPath.set(file.path, stats);
      }
      if (!seenInCommit.has(file.path)) {
        seenInCommit.add(file.path);
        stats.touches += 1;
        stats.prs.add(prKey);
      }
      stats.addedLines += file.added;
      stats.deletedLines += file.deleted;
    }
  }
  const hotspots: HotspotEntry[] = [];
  for (const [path, stats] of statsByPath) {
    if (stats.touches < minTouches) continue;
    const total = stats.addedLines + stats.deletedLines;
    const addRatio = total > 0 ? stats.addedLines / total : 0;
    hotspots.push({
      path,
      touches: stats.touches,
      distinctPRs: stats.prs.size,
      addedLines: stats.addedLines,
      deletedLines: stats.deletedLines,
      addRatio,
      appendHeavy: addRatio >= 0.7 && stats.addedLines > 0,
      fragmentDir: findSiblingFragmentDir(repoRoot, path)?.fragmentDir ?? null,
    });
  }
  hotspots.sort((a, b) =>
    a.touches !== b.touches
      ? b.touches - a.touches
      : a.distinctPRs !== b.distinctPRs
        ? b.distinctPRs - a.distinctPRs
        : cmpAscii(a.path, b.path),
  );
  return {
    ref,
    newestTimestamp,
    cutoffTimestamp,
    intervalHours,
    commitsScanned: commits.length,
    commitsInWindow: inWindow.length,
    minTouches,
    hotspots,
  };
}

type CliArgs = AnalyzeHotspotsOptions & {
  json: boolean;
  help: boolean;
};

function parsePositiveInt(flag: string, value: string | undefined): number {
  if (value === undefined || !/^\d+$/u.test(value)) {
    throw new Error(`Flag ${flag} requires a positive integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`Flag ${flag} requires a positive integer`);
  }
  return parsed;
}

function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = { json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined || token === "--") continue;
    if (token === "--help" || token === "-h") {
      args.help = true;
    } else if (token === "--json") {
      args.json = true;
    } else if (token === "--ref") {
      const value = argv[++i];
      if (value === undefined || value.length === 0) {
        throw new Error("Flag --ref requires a value");
      }
      args.ref = value;
    } else if (token === "--limit") {
      args.limit = parsePositiveInt("--limit", argv[++i]);
    } else if (token === "--interval-hours") {
      args.intervalHours = parsePositiveInt("--interval-hours", argv[++i]);
    } else if (token === "--min-touches") {
      args.minTouches = parsePositiveInt("--min-touches", argv[++i]);
    } else {
      throw new Error(`Unknown flag: ${token}`);
    }
  }
  return args;
}

function formatTable(report: HotspotReport): string {
  const lines = [
    `hotspots: ref=${report.ref} window=${report.intervalHours}h commits=${report.commitsInWindow}/${report.commitsScanned} minTouches=${report.minTouches}`,
  ];
  if (report.hotspots.length === 0) {
    lines.push("no files met the minimum touch threshold");
    return lines.join("\n");
  }
  lines.push("TOUCH  PRs  +ADD/-DEL   ADD%   FRAGMENT                                   PATH");
  for (const entry of report.hotspots) {
    const touches = String(entry.touches).padStart(5);
    const prs = String(entry.distinctPRs).padStart(4);
    const churn = `+${entry.addedLines}/-${entry.deletedLines}`.padEnd(11);
    const pct = `${Math.round(entry.addRatio * 100)}%`.padStart(4);
    const frag = (entry.fragmentDir !== null ? `has ${entry.fragmentDir}` : "no *.d/").padEnd(42);
    lines.push(`${touches} ${prs}  ${churn} ${pct}   ${frag} ${entry.path}`);
  }
  return lines.join("\n");
}

function printUsage(): void {
  console.log(
    "Usage: node tooling/hotspots.ts [--ref <ref>] [--limit <n>] [--interval-hours <h>] [--min-touches <n>] [--json]",
  );
}

if (import.meta.main) {
  let cli: CliArgs | undefined;
  try {
    cli = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`hotspots: ${error instanceof Error ? error.message : String(error)}`);
    printUsage();
    process.exitCode = 2;
  }
  if (cli !== undefined) {
    if (cli.help) {
      printUsage();
    } else {
      const repoRoot = resolve(import.meta.dirname, "../..");
      try {
        const report = analyzeHotspots(repoRoot, {
          ref: cli.ref,
          limit: cli.limit,
          intervalHours: cli.intervalHours,
          minTouches: cli.minTouches,
        });
        console.log(cli.json ? JSON.stringify(report, null, 2) : formatTable(report));
      } catch (error) {
        if (error instanceof InvalidRefError) {
          console.error(`hotspots: ${error.message}`);
          process.exitCode = 2;
        } else {
          throw error;
        }
      }
    }
  }
}
