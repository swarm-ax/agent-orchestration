import type { TestEvent } from "node:test/reporters";

export type FailureEvent =
  | { kind: "started"; name: string }
  | { kind: "summary"; file: string; tests: number; skipped: number }
  | { kind: "failure"; name: string; finishedAt: number; duration: number; timeout: boolean };

function isAbortSignalTimeout(reason: unknown): boolean {
  if (!(reason instanceof Error)) return false;
  const message = "The operation was aborted due to timeout";
  if (reason.name === "TimeoutError" && reason.message === message) return true;
  // Node's isolated runner serializes the DOMException as an Error with only a stack.
  // Undici can omit the stack frames, leaving just the original exception header.
  if (
    reason.name === "Error" &&
    reason.message === "" &&
    reason.stack === `TimeoutError: ${message}`
  )
    return true;
  return /^TimeoutError: The operation was aborted due to timeout\n +at new DOMException \(node:internal\/per_context\/domexception:\d+:\d+\)\n +at Timeout\._onTimeout \(node:internal\/abort_controller:\d+:\d+\)/u.test(
    reason.stack ?? "",
  );
}

function isExplicitTimeout(error: Error | undefined): boolean {
  if (
    error?.name === "Error" &&
    "failureType" in error &&
    error.failureType === "testTimeoutFailure"
  )
    return true;
  const cause = error?.cause;
  if (!(cause instanceof Error)) return false;
  if (isAbortSignalTimeout(cause)) return true;
  // Node wraps the original exception. Require a timeout identity, not a log substring.
  if (cause.name === "Error") {
    if ("code" in cause)
      return (
        cause.code === "ETIMEDOUT" ||
        cause.code === "SQLITE_BUSY" ||
        (cause.code === "ERR_SQLITE_ERROR" && "errcode" in cause && cause.errcode === 5)
      );
    return /^Test timed out(?: after \d+ms)?$/iu.test(cause.message);
  }
  return cause.name === "AbortError" && isAbortSignalTimeout(cause.cause);
}

function isTopLevelHookFailure(data: Extract<TestEvent, { type: "test:fail" }>["data"]): boolean {
  const { error } = data.details;
  return data.name === data.file && "failureType" in error && error.failureType === "hookFailed";
}

const TEST_ASYNC_ACTIVITY_ERROR =
  /^Error: Test(?: hook)? "(?<name>.*)"(?: at [^\n]+:\d+:\d+)? generated asynchronous activity after the test ended\. This activity created the error ".*" and would have caused the test to fail, but instead triggered an (?:uncaughtException|unhandledRejection) event\.$/su;
const RESOURCE_ASYNC_ACTIVITY_ERROR =
  /^Error: A resource generated asynchronous activity after the test ended\. This activity created the error ".*" which triggered an (?:uncaughtException|unhandledRejection) event, caught by the test runner\.$/su;

function isTestEvent(data: { entryFile?: string; file?: string; name?: string }): boolean {
  return data.entryFile !== undefined || (data.file !== undefined && data.name !== data.file);
}

function toDiagnosticFailure(
  data: Extract<TestEvent, { type: "test:diagnostic" }>["data"],
): FailureEvent | undefined {
  const match = TEST_ASYNC_ACTIVITY_ERROR.exec(data.message);
  if (match === null && !RESOURCE_ASYNC_ACTIVITY_ERROR.test(data.message)) return undefined;
  const matchedName = match?.groups?.name;
  const fallbackName =
    data.file !== undefined && data.file !== "" ? data.file : "asynchronous activity";
  return {
    kind: "failure",
    name: matchedName !== undefined && matchedName !== "" ? matchedName : fallbackName,
    finishedAt: Date.now(),
    duration: 0,
    timeout: false,
  };
}

function toCompleteFailure(
  data: Extract<TestEvent, { type: "test:complete" }>["data"],
): FailureEvent | undefined {
  const { error, duration_ms: duration } = data.details;
  // This rollup duplicates failures already emitted by the children.
  if (
    error &&
    "failureType" in error &&
    error.failureType === "subtestsFailed" &&
    (isTestEvent(data) ||
      ("exitCode" in error && error.exitCode === 1 && "signal" in error && error.signal === null))
  )
    return undefined;
  return {
    kind: "failure",
    name: data.name,
    finishedAt: Date.now(),
    duration,
    timeout: isTestEvent(data) && isExplicitTimeout(error),
  };
}

function toFailureEvent({ type, data }: TestEvent): FailureEvent | undefined {
  if (type === "test:diagnostic") return toDiagnosticFailure(data);
  if (type === "test:dequeue" && isTestEvent(data)) return { kind: "started", name: data.name };
  if (type === "test:summary" && data.file !== undefined)
    return {
      kind: "summary",
      file: data.file,
      tests: data.counts.tests,
      skipped: data.counts.skipped,
    };
  // Node emits top-level hook failures separately, without a test:complete event.
  if (type === "test:fail" && isTopLevelHookFailure(data))
    return {
      kind: "failure",
      name: data.name,
      finishedAt: Date.now(),
      duration: data.details.duration_ms,
      timeout: false,
    };
  if (type === "test:complete" && !data.details.passed) return toCompleteFailure(data);
  return undefined;
}

export default async function* failureReporter(
  source: AsyncIterable<TestEvent>,
): AsyncGenerator<string> {
  for await (const raw of source) {
    const event = toFailureEvent(raw);
    if (event) yield JSON.stringify(event) + "\n";
  }
}
