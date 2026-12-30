import type { PyFloat, PyJson } from "./py-json.ts";
// The exception classes orch_landing raises and catches, so the port catches what each Python
// `except` clause catches: every `ValueError` subclass extends `PyValueError`.

/** Python `ValueError`. */
export class PyValueError extends Error {}

/** `MergeChainVerificationError(ValueError)`: carries `diagnostic` printed as `advisory: ...`. */
export class MergeChainVerificationError extends PyValueError {
  readonly diagnostic: string;
  constructor(action: string, diagnostic: string) {
    super(action);
    this.diagnostic = diagnostic;
  }
}

/** `json.JSONDecodeError`; `_command_error` reports it as an invalid response, not by its text. */
export class JsonDecodeError extends PyValueError {}

/** `UnicodeError`, reported like `JsonDecodeError`. */
export class PyUnicodeError extends PyValueError {}

/** `_DupKeyError`: a JSON object repeats a key. */
export class DupKeyError extends PyValueError {
  constructor() {
    super("duplicate key");
  }
}

/** `LandingRetry`: retry with the same landing inputs after resolving the reported cause. */
export class LandingRetry extends PyValueError {}

/** The fixed detail for a queue or merge call that deferred once its marker was written: Python's
 * call ran there, so its outcome is unknown (G3). */
export const unread = (call: string): string => `${call} failed: the outcome could not be read`;

/** `QueueOutcomeUnknown`: the queue operation may have committed. */
export class QueueOutcomeUnknown extends PyValueError {}

/** `_GraphQLRejection`: a definite GraphQL error response with no partial mutation data. */
export class GraphQLRejection extends PyValueError {
  readonly single: boolean;
  constructor(message: string, single = true) {
    super(message);
    this.single = single;
  }
}

/** `UnknownRequiredChecks`: GitHub's rollup did not identify the current head. */
export class UnknownRequiredChecks extends PyValueError {
  readonly command: string | null;
  constructor(message: string, command: string | null = null) {
    super(message);
    this.command = command;
  }
}

/** The exception retains the original value. Its message uses Python's str. */
type CheckHead = string | { raw: PyJson; text: string };

/** `PendingRequiredChecks`. */
export class PendingRequiredChecks extends LandingRetry {
  readonly head: PyJson;
  readonly names: readonly string[];
  recovery?: string;
  constructor(head: CheckHead, names: readonly string[], message?: string) {
    super(
      message ??
        `wait for required checks on ${typeof head === "string" ? head : head.text}, then rerun this command (pending: ${names.join(", ")})`,
    );
    this.head = typeof head === "string" ? head : head.raw;
    this.names = [...names];
  }
}

/** A pending hold the --wait-checks loop does not retry: what an attempt past the call's first
 * effect cannot decide as Python would, held instead of deferring (#1737 R2). */
export class UndecidedRequiredChecks extends PendingRequiredChecks {
  /** Why the port cannot decide it. */
  readonly reason: string;
  constructor(head: CheckHead, names: readonly string[], reason: string) {
    super(head, names);
    this.reason = reason;
  }
}

/** `FailedRequiredChecks`. */
export class FailedRequiredChecks extends LandingRetry {
  readonly head: PyJson;
  readonly names: readonly string[];
  constructor(head: CheckHead, names: readonly string[]) {
    super(
      `required checks failed on ${typeof head === "string" ? head : head.text} (failed: ${names.join(", ")})`,
    );
    this.head = typeof head === "string" ? head : head.raw;
    this.names = [...names];
  }
}

/** `subprocess.SubprocessError`. */
export class SubprocessError extends Error {}

/** `subprocess.CalledProcessError` from a run with `text=True`. */
export class CalledProcessError extends SubprocessError {
  readonly returncode: number;
  readonly stdout: string | null;
  readonly stderr: string | null;
  constructor(returncode: number, stdout: string | null, stderr: string | null) {
    super(`Command returned non-zero exit status ${returncode}.`);
    this.returncode = returncode;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

/** `subprocess.TimeoutExpired`; `timeout` is a Python int (`number`) or float. */
export class TimeoutExpired extends SubprocessError {
  readonly timeout: number | PyFloat;
  constructor(timeout: number | PyFloat) {
    // Narrowed first: scriptc cannot lower String() of a union with an object arm (SC1090).
    const shown = typeof timeout === "number" ? String(timeout) : timeout.toString();
    super(`Command timed out after ${shown} seconds`);
    this.timeout = timeout;
  }
}

/** `OSError`: the program could not start, or a file could not be read. */
export class PyOSError extends Error {
  readonly strerror: string | null;
  constructor(strerror: string | null) {
    super(strerror ?? "");
    this.strerror = strerror;
  }
}

/** `KeyError`; the message is `str(exc)`, the quoted key (`'head'`). */
export class PyKeyError extends Error {}

/** `TypeError`. */
export class PyTypeError extends Error {}

/** A broken internal contract after argv, policy or forge validation. Only constant
 * field descriptions belong here. Never include adapter responses or paths. */
export class LandingInvariant extends PyTypeError {
  lines(): string[] {
    return [
      `error: invalid landing input: ${this.message}`,
      "action: check the land-check arguments and forge adapter output, then rerun land-check --plan",
    ];
  }
}

export class ForgeEncodingError extends LandingInvariant {}

/** `AttributeError`, such as `.get` on a JSON value that is not an object. */
export class PyAttributeError extends Error {}

/**
 * What Python's `except (OSError, ValueError)` around `_read_json` catches from a `ReadJson`: its
 * `PyOSError` and `PyValueError`, and `JSON.parse`'s `SyntaxError` (Python's `JSONDecodeError`).
 */
export const isReadError = (error: unknown): boolean =>
  error instanceof PyOSError || error instanceof PyValueError || error instanceof SyntaxError;
