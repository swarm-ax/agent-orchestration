import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

import {
  formatTestFileTiming,
  readCpuOutputMs,
  resolveClkTck,
  withCpuHookEnv,
} from "./cpu-hook.ts";

export const UNIT_CPU_CAP_MS = 10_000;
export const PROCESS_CPU_CAP_MS = 60_000;

const ENGINE_PREFIX = "engine/";
const GIT_TIMEOUT_MS = 5_000;
const GIT_STRIPPED_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"] as const;
const engineRoot = resolve(import.meta.dirname, "../..");
const realEngineRoot = tryRealpath(engineRoot);

function tryRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function toPosixRelative(base: string, target: string): string | null {
  const rel = relative(base, target).replaceAll("\\", "/");
  if (rel === "" || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return null;
  return rel;
}

export function normalizeEnginePath(path: string, cwd = process.cwd()): string {
  const target = resolve(cwd, path);
  const realTarget = tryRealpath(target);
  return (
    toPosixRelative(realEngineRoot, realTarget) ??
    toPosixRelative(tryRealpath(cwd), realTarget) ??
    toPosixRelative(engineRoot, target) ??
    toPosixRelative(cwd, target) ??
    path.replaceAll("\\", "/").replace(/^\.\//u, "")
  );
}

export type CpuAdvisoryThresholds = {
  readonly unitMs: number;
  readonly processMs: number;
};

export type CpuAdvisoryInput = {
  readonly group: string | null;
  readonly file: string;
  readonly cpuMs: number | null;
  readonly changedFiles: ReadonlySet<string> | null;
  readonly thresholds?: CpuAdvisoryThresholds | undefined;
  readonly githubActions?: boolean | undefined;
};

export type CpuAdvisory = {
  readonly message: string;
  readonly annotation: string | null;
};

export type CpuAdvisoryReporter = (
  group: string | null,
  file: string,
  cpuMs: number | null,
) => void;

const DEFAULT_THRESHOLDS: CpuAdvisoryThresholds = {
  unitMs: UNIT_CPU_CAP_MS,
  processMs: PROCESS_CPU_CAP_MS,
};

function normalizeRelPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function isProcessLikeFile(file: string): boolean {
  return file.endsWith(".process.test.ts") || file.endsWith(".perf.test.ts");
}

export function cpuCapMsForTest(
  group: string | null,
  engineFile: string,
  thresholds: CpuAdvisoryThresholds = DEFAULT_THRESHOLDS,
): number {
  if (group === "unit") return thresholds.unitMs;
  if (
    group === "process" ||
    group === "exclusive" ||
    group === "native" ||
    group === "references-exclusive"
  ) {
    return thresholds.processMs;
  }
  return isProcessLikeFile(engineFile) ? thresholds.processMs : thresholds.unitMs;
}

function formatSeconds(ms: number): string {
  const seconds = ms / 1000;
  return Number.isInteger(seconds) ? `${seconds}s` : `${seconds.toFixed(1)}s`;
}

export function evaluateCpuAdvisory(input: CpuAdvisoryInput): CpuAdvisory | null {
  const { group, file, cpuMs, changedFiles, thresholds = DEFAULT_THRESHOLDS } = input;
  if (changedFiles === null || cpuMs === null) return null;
  const rel = normalizeRelPath(file);
  if (!changedFiles.has(rel)) return null;
  const capMs = cpuCapMsForTest(group, rel, thresholds);
  if (cpuMs <= capMs) return null;
  const repoPath = `${ENGINE_PREFIX}${rel}`;
  const detail =
    `slow test ${repoPath} used ${formatSeconds(cpuMs)} CPU (cap ${formatSeconds(capMs)}); ` +
    `re-measure solo with \`pnpm -C engine exec node tooling/run-tests.ts ${rel}\` ` +
    "and split or extract shared setup into a *.fixture.ts instead of raising timeout weights";
  return {
    message: `advisory: ${detail}`,
    annotation: input.githubActions === true ? `::warning file=${repoPath}::${detail}` : null,
  };
}

function resolvePrBase(env: NodeJS.ProcessEnv): string | null {
  const rawEvent = env.AO_PROCESS_EVENT;
  const event =
    rawEvent !== undefined && rawEvent !== "" ? rawEvent : (env.GITHUB_EVENT_NAME ?? "");
  if (event !== "pull_request") return null;
  const rawBase = env.AO_PROCESS_BASE;
  const base = rawBase !== undefined && rawBase !== "" ? rawBase : (env.CANDIDATE_BASE ?? "");
  const trimmed = base.trim();
  if (trimmed === "" || trimmed.startsWith("-")) return null;
  return trimmed;
}

function gitEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of GIT_STRIPPED_ENV) Reflect.deleteProperty(env, key);
  env.GIT_NO_LAZY_FETCH = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

export function resolveChangedEngineFiles(
  env: NodeJS.ProcessEnv,
  cwd = process.cwd(),
): ReadonlySet<string> | null {
  const base = resolvePrBase(env);
  if (base === null) return null;
  const sanitizedEnv = gitEnv(env);
  try {
    const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      env: sanitizedEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: GIT_TIMEOUT_MS,
    }).trim();
    if (repoRoot === "") return null;
    const raw = execFileSync(
      "git",
      ["diff", "--name-only", "-z", "--diff-filter=ACMR", base, "HEAD", "--", ENGINE_PREFIX],
      {
        cwd: repoRoot,
        env: sanitizedEnv,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: GIT_TIMEOUT_MS,
      },
    );
    const changed = new Set<string>();
    for (const entry of raw.split("\0")) {
      const normalized = normalizeRelPath(entry);
      if (!normalized.startsWith(ENGINE_PREFIX)) continue;
      changed.add(normalized.slice(ENGINE_PREFIX.length));
    }
    return changed;
  } catch {
    return null;
  }
}

export function createCpuAdvisoryReporter(
  env: NodeJS.ProcessEnv,
  cwd = process.cwd(),
  thresholds?: CpuAdvisoryThresholds,
  warn: (line: string) => void = console.warn,
): CpuAdvisoryReporter {
  const changedFiles = resolveChangedEngineFiles(env, cwd);
  const githubActions = env.GITHUB_ACTIONS === "true";
  return (group, file, cpuMs) => {
    try {
      const advisory = evaluateCpuAdvisory({
        group,
        file,
        cpuMs,
        changedFiles,
        thresholds,
        githubActions,
      });
      if (advisory === null) return;
      warn(advisory.message);
      if (advisory.annotation !== null) warn(advisory.annotation);
    } catch {
      // Advisory reporting must never affect test results or exit codes.
    }
  };
}

type TestTimingRecord = {
  readonly file: string;
  readonly duration: number;
  readonly cpuFile: string | null;
  readonly timedOut: boolean;
  readonly stopping: boolean;
  readonly logDuration: boolean;
  readonly timingGroup: string | null;
  readonly collectSummary: boolean;
};

export type TestTimingSession = {
  prepareProbe: () => { cpuFile: string | null; env: NodeJS.ProcessEnv };
  record: (entry: TestTimingRecord) => number | null;
};

export function createTestTimingSession(
  env: NodeJS.ProcessEnv,
  scratch: string,
  cpuAdvisory?: CpuAdvisoryReporter,
): TestTimingSession {
  const clkTck = process.platform === "linux" ? resolveClkTck() : undefined;
  const advisory = cpuAdvisory ?? createCpuAdvisoryReporter(env);
  let cpuFiles = 0;
  let scratchReady = false;
  return {
    prepareProbe() {
      if (clkTck === undefined) return { cpuFile: null, env };
      const cpuFile = join(scratch, `test-cpu-${cpuFiles++}.txt`);
      if (!scratchReady) {
        mkdirSync(scratch, { recursive: true });
        scratchReady = true;
      }
      return { cpuFile, env: withCpuHookEnv(env, cpuFile, clkTck) };
    },
    record(entry) {
      const rawCpuMs = entry.cpuFile !== null ? readCpuOutputMs(entry.cpuFile) : null;
      const cpuMs = entry.timedOut ? null : rawCpuMs;
      if (entry.stopping && !entry.timedOut) return cpuMs;
      if (entry.logDuration && !entry.stopping) {
        console.log(`process-file-duration ${entry.file} ${entry.duration}ms`);
      }
      const group = entry.timingGroup ?? (entry.collectSummary ? "focused" : null);
      if (group !== null) {
        console.log(formatTestFileTiming(group, entry.file, entry.duration, cpuMs));
        if (!entry.timedOut) advisory(group, normalizeEnginePath(entry.file), cpuMs);
      }
      return cpuMs;
    },
  };
}
