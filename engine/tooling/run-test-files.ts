import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { signalGroup } from "../src/lifecycle-supervisor.ts";
import { readFailures, readSummary, type FileResult } from "./test-recovery.ts";
import { createCpuAdvisoryReporter, type CpuAdvisoryReporter } from "./test-timing/cpu-advisory.ts";
import {
  CPU_HOOK_FLAG,
  formatTestFileTiming,
  readCpuOutputMs,
  resolveClkTck,
  stripCpuHook,
  withCpuHookEnv,
} from "./test-timing/cpu-hook.ts";

const useProcessGroups = process.platform !== "win32";
const terminationGraceMs = 2_000;
const engineRoot = resolve(import.meta.dirname, "..");
const realEngineRoot = tryRealpath(engineRoot);
const reporter = fileURLToPath(new URL("./test-failure-reporter.ts", import.meta.url));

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

export type FocusedOptionValues = {
  group?: string;
  shard?: string;
  "files-file"?: string;
  lint?: boolean;
  "print-test-path"?: boolean;
};

export function validateFocusedArgs(
  values: FocusedOptionValues,
  positionals: readonly string[],
  cwd = process.cwd(),
): string[] {
  if (values.group !== undefined) throw new Error("--group cannot be combined with test files");
  if (values.shard !== undefined) throw new Error("--shard cannot be combined with test files");
  if (values["files-file"] !== undefined)
    throw new Error("--files-file cannot be combined with test files");
  if (values.lint === true) throw new Error("--lint cannot be combined with test files");
  if (values["print-test-path"] === true)
    throw new Error("--print-test-path cannot be combined with test files");
  const seen = new Set<string>();
  const validated: string[] = [];
  for (const file of positionals) {
    const full = resolve(cwd, file);
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(full);
    } catch {
      throw new Error(`Test file not found: ${file}`);
    }
    if (!stat.isFile()) throw new Error(`Not a file: ${file}`);
    if (!file.endsWith(".test.ts")) throw new Error(`Not a .test.ts file: ${file}`);
    if (!seen.has(full)) {
      seen.add(full);
      validated.push(file);
    }
  }
  return validated;
}

export function reportFocusedSummaries(
  files: readonly string[],
  results: readonly FileResult[],
  cwd = process.cwd(),
): void {
  const byFile = new Map(results.map((result) => [result.file, result]));
  let totalRan = 0;
  for (const file of files) {
    const result = byFile.get(file);
    if (result === undefined) {
      process.exitCode ??= 1;
      continue;
    }
    const { summary } = result;
    const expectedFile = resolve(cwd, file);
    const matchedSummary =
      summary !== null && resolve(summary.file) === expectedFile ? summary : null;
    if (result.failed) {
      if (matchedSummary !== null)
        totalRan += Math.max(0, matchedSummary.tests - matchedSummary.skipped);
      process.exitCode ??= 1;
      continue;
    }
    if (matchedSummary === null || matchedSummary.tests === 0) {
      console.error(`${file}: no tests found`);
      process.exitCode ??= 1;
      continue;
    }
    const ran = matchedSummary.tests - matchedSummary.skipped;
    if (ran <= 0) {
      console.error(`${file}: all ${matchedSummary.tests} tests are skipped`);
      process.exitCode ??= 1;
      continue;
    }
    totalRan += ran;
  }
  console.log(`ran ${totalRan} tests in ${files.length} files`);
}

const STRIPPED_VALUE_FLAG = /^--test[-_]reporter(?:[-_]destination)?$/u;
const STRIPPED_EQUALS_FLAG = /^--test[-_]reporter(?:[-_]destination)?=/u;

function focusedExecArgv(execArgv: readonly string[]): string[] {
  const forwarded: string[] = [];
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i];
    if (arg === undefined || arg === "--test") continue;
    if (STRIPPED_VALUE_FLAG.test(arg)) {
      i += 1;
      continue;
    }
    if (STRIPPED_EQUALS_FLAG.test(arg)) continue;
    forwarded.push(arg);
  }
  return forwarded;
}

function buildFileArgs(
  file: string,
  report: string | null,
  collectSummary: boolean,
  isolate: boolean,
  attachCpuHook: boolean,
): string[] {
  const target = resolve(file);
  const baseExecArgv = stripCpuHook(process.execArgv);
  const hookArgs = attachCpuHook ? [CPU_HOOK_FLAG] : [];
  if ((collectSummary || !isolate) && report !== null) {
    return [
      ...focusedExecArgv(baseExecArgv),
      ...hookArgs,
      "--test-reporter=spec",
      "--test-reporter-destination=stdout",
      `--test-reporter=${reporter}`,
      `--test-reporter-destination=${report}`,
      "--",
      target,
    ];
  }
  if (report === null && baseExecArgv.length === 0) return [...hookArgs, target];
  return [
    ...baseExecArgv,
    ...hookArgs,
    "--test",
    // Without process groups, make the test file itself the process we can terminate.
    ...(useProcessGroups ? [] : ["--test-isolation=none"]),
    "--test-reporter=spec",
    ...(report !== null
      ? [
          "--test-reporter-destination=stdout",
          `--test-reporter=${reporter}`,
          `--test-reporter-destination=${report}`,
        ]
      : []),
    "--",
    target,
  ];
}

function signalTest(child: ChildProcess, signal: NodeJS.Signals | 0): boolean {
  if (child.pid === undefined) return false;
  if (useProcessGroups) return signalGroup(child.pid, signal);
  return child.exitCode === null && child.signalCode === null && child.kill(signal);
}

async function terminateTests(children: ChildProcess[]): Promise<void> {
  // Retain group IDs even if their leaders exit before their descendants.
  for (const child of children) signalTest(child, "SIGTERM");
  const deadline = performance.now() + terminationGraceMs;
  while (children.some((child) => signalTest(child, 0))) {
    const remaining = deadline - performance.now();
    if (remaining < 1) break;
    await delay(Math.min(remaining, 25));
  }
  for (const child of children) {
    if (signalTest(child, 0)) signalTest(child, "SIGKILL");
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.unref();
  }
}

export class TestFiles {
  readonly #env: NodeJS.ProcessEnv;
  readonly #active = new Map<string, ChildProcess>();
  readonly #stopped = Promise.withResolvers<void>();
  readonly #scratch: string;
  readonly #fileTimeoutMs: (file: string) => number;
  readonly #clkTck: number | undefined;
  readonly #cpuAdvisory: CpuAdvisoryReporter;
  #reports = 0;
  #cpuFiles = 0;
  #scratchReady = false;
  #stopping = false;

  constructor(
    env: NodeJS.ProcessEnv,
    scratch: string,
    fileTimeoutMs: (file: string) => number,
    cpuAdvisory?: CpuAdvisoryReporter,
  ) {
    this.#env = Object.hasOwn(env, "NODE_COMPILE_CACHE")
      ? env
      : { ...env, NODE_COMPILE_CACHE: join(scratch, "node-compile-cache") };
    this.#scratch = scratch;
    this.#fileTimeoutMs = fileTimeoutMs;
    this.#clkTck = process.platform === "linux" ? resolveClkTck() : undefined;
    this.#cpuAdvisory = cpuAdvisory ?? createCpuAdvisoryReporter(env);
  }

  stop(code: number, reason: string): void {
    if (this.#stopping) return;
    this.#stopping = true;
    process.exitCode = code;
    console.error(`${reason}; still-running files: ${JSON.stringify([...this.#active.keys()])}`);
    void terminateTests([...this.#active.values()]).then(
      this.#stopped.resolve,
      this.#stopped.reject,
    );
  }

  async run(
    paths: string[],
    limit: number,
    logDuration: boolean,
    capture: boolean,
    collectSummary = false,
    isolate = true,
    stopOnResult?: (result: FileResult) => string | undefined,
    timingGroup: string | null = null,
  ): Promise<FileResult[]> {
    const results: FileResult[] = [];
    let draining = false;
    const runFile = async (file: string) => {
      const result = await this.#runFile(
        file,
        logDuration,
        capture,
        collectSummary,
        isolate,
        timingGroup,
      );
      results.push(result);
      if (!this.#stopping && !draining) {
        const reason = stopOnResult?.(result);
        if (reason !== undefined) {
          draining = true;
          process.exitCode ??= 1;
          console.error(
            `${reason}; draining in-flight files: ${JSON.stringify([...this.#active.keys()])}`,
          );
        }
      }
    };
    const files = paths.values();
    const worker = async () => {
      while (!this.#stopping && !draining) {
        const next = files.next();
        if (next.done === true) return;
        await runFile(next.value);
      }
    };
    const work = Promise.all(Array.from({ length: Math.min(limit, paths.length) }, worker));
    await Promise.race([work, this.#stopped.promise]);
    if (this.#stopping) await this.#stopped.promise;
    return results;
  }

  #prepareCpuProbe(): { cpuFile: string | null; env: NodeJS.ProcessEnv } {
    if (this.#clkTck === undefined) return { cpuFile: null, env: this.#env };
    const cpuFile = join(this.#scratch, `test-cpu-${this.#cpuFiles++}.txt`);
    if (!this.#scratchReady) {
      mkdirSync(this.#scratch, { recursive: true });
      this.#scratchReady = true;
    }
    return { cpuFile, env: withCpuHookEnv(this.#env, cpuFile, this.#clkTck) };
  }

  #recordTiming(
    file: string,
    duration: number,
    cpuFile: string | null,
    timedOut: boolean,
    logDuration: boolean,
    timingGroup: string | null,
  ): number | null {
    const rawCpuMs = cpuFile !== null ? readCpuOutputMs(cpuFile) : null;
    const cpuMs = timedOut ? null : rawCpuMs;
    if (this.#stopping && !timedOut) return cpuMs;
    if (logDuration && !this.#stopping) console.log(`process-file-duration ${file} ${duration}ms`);
    if (timingGroup !== null) {
      console.log(formatTestFileTiming(timingGroup, file, duration, cpuMs));
      if (!timedOut) this.#cpuAdvisory(timingGroup, normalizeEnginePath(file), cpuMs);
    }
    return cpuMs;
  }

  async #runFile(
    file: string,
    logDuration: boolean,
    capture: boolean,
    collectSummary: boolean,
    isolate: boolean,
    timingGroup: string | null,
  ): Promise<FileResult> {
    const started = performance.now();
    const startedAt = Date.now();
    const report =
      capture || collectSummary
        ? join(this.#scratch, `test-failures-${this.#reports++}.jsonl`)
        : null;
    const { cpuFile, env } = this.#prepareCpuProbe();
    const args = buildFileArgs(file, report, collectSummary, isolate, cpuFile !== null);
    const child = spawn(process.execPath, args, {
      detached: useProcessGroups,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    this.#active.set(file, child);
    child.stdout.pipe(process.stdout, { end: false });
    child.stderr.pipe(process.stderr, { end: false });
    const timeoutMs = this.#fileTimeoutMs(file);
    const closed = new Promise<[number | null, NodeJS.Signals | null]>((complete) => {
      child.on("error", (error) => console.error(`could not run ${file}: ${error.message}`));
      child.once("close", (code, signal) => complete([code, signal]));
    });
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<"deadline">((expire) => {
      timer = setTimeout(expire, timeoutMs, "deadline").unref();
    });
    const raced = await Promise.race([closed, deadline]);
    clearTimeout(timer);
    const timedOut = raced === "deadline" && !this.#stopping;
    const timedOutAt = timedOut
      ? await this.#killTimedOutFile(file, child, timeoutMs, capture)
      : undefined;
    this.#active.delete(file);
    const duration = Math.round(performance.now() - started);
    const cpuMs = this.#recordTiming(file, duration, cpuFile, timedOut, logDuration, timingGroup);
    const failed = raced === "deadline" || raced[0] !== 0;
    const controlled = timedOutAt !== undefined || (raced !== "deadline" && raced[0] === 1);
    if (failed && !this.#stopping)
      console.error(
        `test file failed: ${file} (${raced === "deadline" ? raced : (raced[1] ?? raced[0] ?? "spawn error")})`,
      );
    const failures =
      capture && report !== null && failed && controlled
        ? readFailures(report, file, startedAt, timedOutAt)
        : null;
    const summary = collectSummary && report !== null ? readSummary(report) : null;
    return { file, duration, cpuMs, timeoutMs, failed, failures, summary };
  }
  async #killTimedOutFile(
    file: string,
    child: ChildProcess,
    timeoutMs: number,
    capture: boolean,
  ): Promise<number | undefined> {
    if (this.#stopping) return undefined;
    const message =
      `test file timed out after ${timeoutMs}ms: ${file} ` +
      "(action: split the test file, share setup/fixtures, or remove duplicate work; do not add or raise weights.d entries to mask slow tests)";
    if (!capture) {
      this.stop(1, message);
      return undefined;
    }
    console.error(`${message}; still-running files: ${JSON.stringify([...this.#active.keys()])}`);
    const deadline = child.exitCode === null && child.signalCode === null ? Date.now() : undefined;
    await terminateTests([child]);
    return deadline;
  }
}
