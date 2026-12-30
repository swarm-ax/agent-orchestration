import { spawn, type ChildProcess } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { signalGroup } from "../src/lifecycle-supervisor.ts";
import { readFailures, readSummary, type FileResult } from "./test-recovery.ts";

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
): string[] {
  const target = resolve(file);
  if ((collectSummary || !isolate) && report !== null) {
    return [
      ...focusedExecArgv(process.execArgv),
      "--test-reporter=spec",
      "--test-reporter-destination=stdout",
      `--test-reporter=${reporter}`,
      `--test-reporter-destination=${report}`,
      "--",
      target,
    ];
  }
  if (report === null && process.execArgv.length === 0) return [target];
  return [
    ...process.execArgv,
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
  #reports = 0;
  #stopping = false;

  constructor(env: NodeJS.ProcessEnv, scratch: string, fileTimeoutMs: (file: string) => number) {
    this.#env = Object.hasOwn(env, "NODE_COMPILE_CACHE")
      ? env
      : { ...env, NODE_COMPILE_CACHE: join(scratch, "node-compile-cache") };
    this.#scratch = scratch;
    this.#fileTimeoutMs = fileTimeoutMs;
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
    serialFile?: string,
    collectSummary = false,
    isolate = true,
  ): Promise<FileResult[]> {
    const results: FileResult[] = [];
    const runFile = async (file: string) => {
      results.push(await this.#runFile(file, logDuration, capture, collectSummary, isolate));
    };
    // The burst starts 128 Node writers at once. Keep it in its selected shard and
    // drain the other workers before running it so their subprocess deadlines stay meaningful.
    const serialKey =
      serialFile === undefined ? undefined : normalizeEnginePath(serialFile, engineRoot);
    const serialPaths =
      serialKey === undefined
        ? []
        : paths.filter((file) => normalizeEnginePath(file) === serialKey);
    const parallelPaths = paths.filter(
      (file) => serialKey === undefined || normalizeEnginePath(file) !== serialKey,
    );
    const files = parallelPaths.values();
    const worker = async () => {
      while (!this.#stopping) {
        const next = files.next();
        if (next.done === true) return;
        await runFile(next.value);
      }
    };
    const work = async () => {
      await Promise.all(Array.from({ length: Math.min(limit, parallelPaths.length) }, worker));
      for (const file of serialPaths) {
        if (this.#stopping) return;
        await runFile(file);
      }
    };
    await Promise.race([work(), this.#stopped.promise]);
    if (this.#stopping) await this.#stopped.promise;
    return results;
  }

  async #runFile(
    file: string,
    logDuration: boolean,
    capture: boolean,
    collectSummary: boolean,
    isolate: boolean,
  ): Promise<FileResult> {
    const started = performance.now();
    const startedAt = Date.now();
    const report =
      capture || collectSummary
        ? join(this.#scratch, `test-failures-${this.#reports++}.jsonl`)
        : null;
    const args = buildFileArgs(file, report, collectSummary, isolate);
    const child = spawn(process.execPath, args, {
      detached: useProcessGroups,
      env: this.#env,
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
    const timedOutAt =
      raced === "deadline"
        ? await this.#killTimedOutFile(file, child, timeoutMs, capture)
        : undefined;
    this.#active.delete(file);
    const duration = Math.round(performance.now() - started);
    if (logDuration && !this.#stopping) console.log(`process-file-duration ${file} ${duration}ms`);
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
    return { file, duration, timeoutMs, failed, failures, summary };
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
      "(if it legitimately takes > 60s, add its weight in engine/tooling/test-timing/weights.d/<slug>.json)";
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
