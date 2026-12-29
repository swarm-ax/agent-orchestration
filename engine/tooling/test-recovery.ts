import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import {
  classifyTimeouts,
  createContentionSampler,
  parseFlakyRecoveryArtifact,
  type ContentionSample,
  type ContentionSampler,
  type TimeoutTestFailure,
} from "@swarm-ax/swarmready-tools/ci-recovery";

import type { TestFiles } from "./run-test-files.ts";
import type { FailureEvent } from "./test-failure-reporter.ts";

const recoveryArtifact = "swarmready-flaky-recovery.json";

export function startTestRecovery(group: string | undefined): ContentionSampler | null {
  if (group !== "process" && group !== "references" && group !== "unit") return null;
  rmSync(recoveryArtifact, { force: true });
  const sampler = createContentionSampler();
  sampler.start();
  return sampler;
}

export type FileSummary = {
  file: string;
  tests: number;
  skipped: number;
};

export type FileResult = {
  file: string;
  duration: number;
  cpuMs?: number | null;
  timeoutMs: number;
  failed: boolean;
  failures: TimeoutTestFailure[] | null;
  summary: FileSummary | null;
};

export function readSummary(report: string): FileSummary | null {
  try {
    const raw = readFileSync(report, "utf8").trim();
    if (raw === "") return null;
    for (const line of raw.split("\n")) {
      const event = JSON.parse(line) as FailureEvent;
      if (event.kind === "summary")
        return { file: event.file, tests: event.tests, skipped: event.skipped };
    }
    return null;
  } catch {
    return null;
  }
}

export function readFailures(
  report: string,
  file: string,
  startedAt: number,
  deadline: number | undefined,
): TimeoutTestFailure[] | null {
  let events: FailureEvent[];
  try {
    events = readFileSync(report, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as FailureEvent);
  } catch {
    return null;
  }
  const failures = events.flatMap<TimeoutTestFailure>((event) =>
    event.kind === "failure"
      ? ([
          {
            file,
            testName: event.name,
            startedAt: Math.max(startedAt, event.finishedAt - event.duration),
            finishedAt: event.finishedAt,
            errorName: null,
            errorCode: null,
            message: event.timeout ? "Test timed out" : "Non-timeout test failure",
            timedOutByRunner: false,
          },
        ] satisfies TimeoutTestFailure[])
      : [],
  );
  if (deadline === undefined)
    return events.some((event) => event.kind === "summary") && failures.length > 0
      ? failures
      : null;
  const test = events.findLast((event) => event.kind === "started");
  if (!test) return null;
  failures.push({
    file,
    testName: test.name,
    startedAt,
    finishedAt: deadline,
    errorName: null,
    errorCode: null,
    message: "File deadline exceeded",
    timedOutByRunner: true,
  });
  return failures;
}

export function unrecoverableReason(result: FileResult): string | null {
  if (!result.failed) return null;
  const analysis = classifyTimeouts({
    processExit: result.failures === null ? "crashed" : "completed",
    failures: result.failures ?? [],
    samples: [],
  });
  return analysis.classification === "functional" || analysis.classification === "environment"
    ? analysis.summary
    : null;
}

export function isGuaranteedUnrecoverable(result: FileResult): boolean {
  return unrecoverableReason(result) !== null;
}

export async function recoverTestFiles(
  tests: TestFiles,
  failed: FileResult[],
  samples: readonly ContentionSample[],
  weight: (file: string) => number,
): Promise<boolean> {
  const analysis = classifyTimeouts({
    processExit: failed.some((result) => result.failures === null) ? "crashed" : "completed",
    failures: failed.flatMap((result) => result.failures ?? []),
    samples,
  });
  console.error(`test recovery: ${analysis.summary}`);
  const { classification } = analysis;
  if (
    !analysis.recoverable ||
    (classification !== "contention-cpu" &&
      classification !== "contention-memory" &&
      classification !== "contention-mixed")
  )
    return false;
  console.log(`Retrying ${analysis.failingFiles.length} files in isolation (concurrency 1)`);
  const isolated = await tests.run([...analysis.failingFiles], 1, false, true);
  if (
    isolated.length !== failed.length ||
    isolated.some((result) => result.failed) ||
    process.exitCode !== undefined
  )
    return false;

  const entries = isolated.map(({ file, duration, timeoutMs }) => ({
    file,
    classification,
    isolatedDurationMs: duration,
    triggers: [
      ...new Set(
        analysis.failures
          .filter((failure) => failure.file === file)
          .flatMap((failure) => failure.triggers),
      ),
    ],
    tests: [
      ...new Set(
        analysis.failures
          .filter((failure) => failure.file === file)
          .map((failure) => failure.testName),
      ),
    ],
    performanceMarginWarning: duration > timeoutMs / 2 || duration > weight(file) * 3_000,
  }));
  const parsed = parseFlakyRecoveryArtifact({ schema: 1, entries });
  if (!parsed.ok) throw new Error(parsed.reason);
  const evidence = JSON.stringify(parsed.artifact);
  if (Buffer.byteLength(evidence) > 128 * 1024)
    throw new Error("Flake recovery artifact exceeds 128 KiB");
  const summary = entries.map(
    (entry) =>
      `- ${entry.file}: ${entry.isolatedDurationMs}ms isolated${entry.performanceMarginWarning ? " (performance-margin)" : ""}; pressure ${JSON.stringify(analysis.failures.filter((failure) => failure.file === entry.file).map((failure) => failure.window))}`,
  );
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath !== undefined && summaryPath !== "")
    appendFileSync(summaryPath, "### Isolated test recovery\n" + summary.join("\n") + "\n");
  writeFileSync(recoveryArtifact, evidence, { flag: "wx" });
  for (const line of summary) console.log(line);
  for (const { file, tests: names } of entries)
    for (const name of names) console.log(`SWARMREADY_INTERMITTENT_TEST ${file}::${name}`);
  return true;
}
