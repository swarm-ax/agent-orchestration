import type { TestEvent } from "node:test/reporters";

export type FailureEvent =
  | { kind: "started"; name: string }
  | { kind: "summary" }
  | { kind: "failure"; name: string; finishedAt: number; duration: number; timeout: boolean };

function isAbortSignalTimeout(reason: unknown): boolean {
  if (!(reason instanceof Error)) return false;
  if (
    reason.name === "TimeoutError" &&
    reason.message === "The operation was aborted due to timeout"
  )
    return true;
  // Node's isolated runner serializes the DOMException as an Error with only a stack.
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
  // Node wraps the original exception. Require a timeout identity, not a log substring.
  if (cause.name === "Error") {
    if ("code" in cause) return cause.code === "ETIMEDOUT" || cause.code === "SQLITE_BUSY";
    return /^Test timed out(?: after \d+ms)?$/iu.test(cause.message);
  }
  return (
    isAbortSignalTimeout(cause) ||
    (cause.name === "AbortError" && isAbortSignalTimeout(cause.cause))
  );
}

export default async function* failureReporter(
  source: AsyncIterable<TestEvent>,
): AsyncGenerator<string> {
  for await (const { type, data } of source) {
    let event: FailureEvent | undefined;
    if (type === "test:dequeue" && data.entryFile !== undefined)
      event = { kind: "started", name: data.name };
    if (type === "test:summary" && data.file !== undefined) event = { kind: "summary" };
    if (type === "test:complete" && !data.details.passed) {
      const { error, duration_ms: duration } = data.details;
      // This rollup duplicates failures already emitted by the children.
      if (
        error &&
        "failureType" in error &&
        error.failureType === "subtestsFailed" &&
        (data.entryFile !== undefined ||
          ("exitCode" in error &&
            error.exitCode === 1 &&
            "signal" in error &&
            error.signal === null))
      )
        continue;
      event = {
        kind: "failure",
        name: data.name,
        finishedAt: Date.now(),
        duration,
        timeout: data.entryFile !== undefined && isExplicitTimeout(error),
      };
    }
    if (event) yield JSON.stringify(event) + "\n";
  }
}
