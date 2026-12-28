import { spawn, type ChildProcess } from "node:child_process";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { signalGroup } from "../src/lifecycle-supervisor.ts";
import { readFailures, type FileResult } from "./test-recovery.ts";

const useProcessGroups = process.platform !== "win32";
const terminationGraceMs = 2_000;
const reporter = fileURLToPath(new URL("./test-failure-reporter.ts", import.meta.url));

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
  ): Promise<FileResult[]> {
    const results: FileResult[] = [];
    const runFile = async (file: string) => {
      results.push(await this.#runFile(file, logDuration, capture));
    };
    // The burst starts 128 Node writers at once. Keep it in its selected shard and
    // drain the other workers before running it so their subprocess deadlines stay meaningful.
    const files = paths.filter((file) => file !== serialFile).values();
    const worker = async () => {
      while (!this.#stopping) {
        const next = files.next();
        if (next.done === true) return;
        await runFile(next.value);
      }
    };
    const work = async () => {
      await Promise.all(Array.from({ length: Math.min(limit, paths.length) }, worker));
      if (!this.#stopping && serialFile !== undefined && paths.includes(serialFile))
        await runFile(serialFile);
    };
    await Promise.race([work(), this.#stopped.promise]);
    if (this.#stopping) await this.#stopped.promise;
    return results;
  }

  async #runFile(file: string, logDuration: boolean, capture: boolean): Promise<FileResult> {
    const started = performance.now();
    const startedAt = Date.now();
    const report = capture ? join(this.#scratch, `test-failures-${this.#reports++}.jsonl`) : null;
    const direct = report === null && process.execArgv.length === 0;
    const args = direct
      ? [...process.execArgv, resolve(file)]
      : [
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
          resolve(file),
        ];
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
      report !== null && failed && controlled
        ? readFailures(report, file, startedAt, timedOutAt)
        : null;
    return { file, duration, timeoutMs, failed, failures };
  }
  async #killTimedOutFile(
    file: string,
    child: ChildProcess,
    timeoutMs: number,
    capture: boolean,
  ): Promise<number | undefined> {
    if (this.#stopping) return undefined;
    const message = `test file timed out after ${timeoutMs}ms: ${file}`;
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
