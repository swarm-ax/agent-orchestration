import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { isMainThread } from "node:worker_threads";

export const DEFAULT_CLK_TCK = 100;
const CPU_OUTPUT_ENV = "AO_TEST_CPU_OUTPUT";
const CPU_PARENT_PID_ENV = "AO_TEST_CPU_PARENT_PID";
const CPU_CLK_TCK_ENV = "AO_TEST_CPU_CLK_TCK";
const CPU_HOOK_PATH = import.meta.filename;
export const CPU_HOOK_FLAG = `--require=${CPU_HOOK_PATH}`;

const PROC_SELF_STAT = "/proc/self/stat";
const UNSIGNED_INT = /^\d+$/u;

// In Linux /proc/<pid>/stat, fields 14..17 (utime, stime, cutime, cstime) sit at
// zero-based offsets 11..14 after the closing `)` of comm and its trailing space.
const UTIME_INDEX = 11;
const STIME_INDEX = 12;
const CUTIME_INDEX = 13;
const CSTIME_INDEX = 14;
const MIN_FIELDS_AFTER_COMM = CSTIME_INDEX + 1;

function parseNonNegativeInt(raw: string | undefined): number | null {
  if (raw === undefined || !UNSIGNED_INT.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

export function parseProcStatCpuMs(statContent: string, clkTck = DEFAULT_CLK_TCK): number | null {
  if (!Number.isFinite(clkTck) || clkTck <= 0) return null;
  const closeParen = statContent.lastIndexOf(")");
  if (closeParen < 0 || statContent[closeParen + 1] !== " ") return null;
  const fields = statContent
    .slice(closeParen + 2)
    .trim()
    .split(/\s+/u);
  if (fields.length < MIN_FIELDS_AFTER_COMM) return null;
  const utime = parseNonNegativeInt(fields[UTIME_INDEX]);
  const stime = parseNonNegativeInt(fields[STIME_INDEX]);
  const cutime = parseNonNegativeInt(fields[CUTIME_INDEX]);
  const cstime = parseNonNegativeInt(fields[CSTIME_INDEX]);
  if (utime === null || stime === null || cutime === null || cstime === null) return null;
  return Math.round(((utime + stime + cutime + cstime) * 1000) / clkTck);
}

export function readProcStatCpuMs(
  statPath = PROC_SELF_STAT,
  clkTck = DEFAULT_CLK_TCK,
): number | null {
  try {
    return parseProcStatCpuMs(readFileSync(statPath, "utf8"), clkTck);
  } catch {
    return null;
  }
}

export function readCpuOutputMs(outputPath: string): number | null {
  let raw: string;
  try {
    raw = readFileSync(outputPath, "utf8").trim();
  } catch {
    return null;
  } finally {
    try {
      rmSync(outputPath, { force: true });
    } catch {
      // Scratch directory cleanup removes any leftover temp files at session end.
    }
  }
  return parseNonNegativeInt(raw);
}

export function formatTestFileTiming(
  group: string,
  file: string,
  wallMs: number,
  cpuMs: number | null,
): string {
  const cpu = cpuMs === null ? "na" : `${cpuMs}ms`;
  return `test-file-timing group=${group} file=${file} wall=${wallMs}ms cpu=${cpu}`;
}

let cachedClkTck: number | undefined;
export function resolveClkTck(): number {
  if (cachedClkTck !== undefined) return cachedClkTck;
  try {
    const raw = execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }).trim();
    const value = Number(raw);
    cachedClkTck = Number.isFinite(value) && value > 0 ? value : DEFAULT_CLK_TCK;
  } catch {
    cachedClkTck = DEFAULT_CLK_TCK;
  }
  return cachedClkTck;
}

export function stripCpuHook(execArgv: readonly string[]): string[] {
  const cleaned: string[] = [];
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i];
    if (arg === undefined || arg === CPU_HOOK_FLAG) continue;
    if ((arg === "--require" || arg === "-r") && execArgv[i + 1] === CPU_HOOK_PATH) {
      i += 1;
      continue;
    }
    cleaned.push(arg);
  }
  return cleaned;
}

export function withCpuHookEnv(
  baseEnv: NodeJS.ProcessEnv,
  outputPath: string,
  clkTck: number,
): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    [CPU_OUTPUT_ENV]: outputPath,
    [CPU_PARENT_PID_ENV]: String(process.pid),
    [CPU_CLK_TCK_ENV]: String(clkTck),
  };
}

function resolveEnvClkTck(raw: string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_CLK_TCK;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CLK_TCK;
}

// Preloaded via --require (not NODE_OPTIONS) so Node's --test coordinator runs it directly
// (Node --test skips --import in the coordinator), while gating on isMainThread and process.ppid
// ensures worker_threads.Worker instances, isolated workers, and grandchildren never write.
function installCpuExitHook(): void {
  if (!isMainThread) return;
  const outputPath = process.env[CPU_OUTPUT_ENV];
  const parentPid = parseNonNegativeInt(process.env[CPU_PARENT_PID_ENV]);
  if (outputPath === undefined || outputPath === "" || parentPid === null) return;
  if (process.ppid !== parentPid) return;
  const clkTck = resolveEnvClkTck(process.env[CPU_CLK_TCK_ENV]);
  process.on("exit", () => {
    const cpuMs = readProcStatCpuMs(PROC_SELF_STAT, clkTck);
    if (cpuMs === null) return;
    try {
      writeFileSync(outputPath, `${cpuMs}\n`, "utf8");
    } catch {
      // Never disturb test exit status or stdio if scratch is already gone.
    }
  });
}

installCpuExitHook();
