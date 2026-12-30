import { plainPath } from "../../../commands-dispatch/pycompat.ts";
import { Defer } from "../../review/report-text.ts";
import { adapterQueueRejected, isPendingChecksRejection } from "./classify.ts";
import {
  LandingRetry,
  PendingRequiredChecks,
  LandingInvariant,
  PyOSError,
  PyTypeError,
  PyValueError,
  QueueOutcomeUnknown,
  SubprocessError,
  TimeoutExpired,
} from "./errors.ts";
import { commandError } from "./forge-text.ts";
import { capped, checkArgv, spawned } from "./gh.ts";
import type { GhContext, Seconds } from "./gh.ts";
import {
  floatRepr,
  isDict,
  isList,
  PyFloat,
  PyInt,
  pyJsonLoads,
  type PyJson,
  type PyObject,
} from "./py-json.ts";
import { redactSecretValues, secretCut } from "./redact.ts";
// `orch_landing_base.run_executable_adapter`: the trusted executable behind `--adapter`, given the
// request as JSON on stdin under the landing deadline. Its failures sort as the queue needs them:
// a pending hold, an unknown outcome, a retry, or the operation's own `ValueError`.
import { checkHead } from "./required-checks.ts";

export interface AdapterOptions {
  /** The queue's own recovery is running: a failure that may have queued is an unknown outcome. */
  recoverQueue?: boolean;
  /** Check names already known to be pending. */
  pendingChecks?: readonly string[];
  timeout?: Seconds | undefined;
  /** A `time.monotonic()` reading. */
  deadline?: number | undefined;
}

/** `json.dumps(value)`: `", "` and `": "` separators, every non-ASCII code unit as `\uXXXX`. */
export function pyDumps(value: PyJson): string {
  if (value instanceof PyFloat) {
    const number = value.value;
    if (Number.isNaN(number)) return "NaN";
    return Number.isFinite(number) ? floatRepr(number) : number > 0 ? "Infinity" : "-Infinity";
  }
  if (value instanceof PyInt) return value.toString();
  if (isList(value)) return `[${value.map(pyDumps).join(", ")}]`;
  if (isDict(value)) {
    const members: string[] = [];
    value.forEach((item, key) => members.push(`${pyDumps(key)}: ${pyDumps(item)}`));
    return `{${members.join(", ")}}`;
  }
  const text = JSON.stringify(value);
  let ascii = "";
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    ascii += code < 0x7f ? text.charAt(index) : "\\u" + code.toString(16).padStart(4, "0");
  }
  return ascii;
}

/** `json.dumps(value, separators=(",", ":"))`: `pyDumps` without the spaces after the separators. */
export function pyDumpsCompact(value: PyJson): string {
  if (isList(value)) return `[${value.map(pyDumpsCompact).join(",")}]`;
  if (!isDict(value)) return pyDumps(value);
  const members: string[] = [];
  value.forEach((item, key) => members.push(`${pyDumps(key)}:${pyDumpsCompact(item)}`));
  return `{${members.join(",")}}`;
}

/** `os.path.abspath(os.path.expanduser(adapter))` of the realpath `_validate_adapter` leaves; any
 * other spelling defers. */
function adapterPath(adapter: string): string {
  if (
    !adapter.startsWith("/") ||
    plainPath(adapter) !== adapter ||
    adapter.split("/").includes("..")
  )
    throw new Defer("Python expands and normalizes this adapter path");
  return adapter;
}

function pendingHold(current: PyObject | null, names: readonly string[]): PendingRequiredChecks {
  if (current === null) throw new LandingInvariant("'NoneType' object is not subscriptable");
  const head = current.get("head");
  if (head === undefined) throw new LandingInvariant("'head'");
  return new PendingRequiredChecks(checkHead(head), names.length > 0 ? names : ["required checks"]);
}

/** The adapter's failure, as `run_executable_adapter` raises it; other errors pass through. */
function adapterError(
  error: unknown,
  operation: string,
  current: PyObject | null,
  options: AdapterOptions,
): unknown {
  if (!(
    error instanceof PyOSError ||
    error instanceof PyValueError ||
    error instanceof SubprocessError
  ))
    return error;
  const pending = options.pendingChecks ?? [];
  if (operation === "queue" || operation === "merge") {
    if (
      operation === "queue" &&
      isPendingChecksRejection(
        error,
        pending.map((s): unknown => s),
      )
    )
      return pendingHold(current, pending);
    const late = options.recoverQueue === true || error instanceof TimeoutExpired;
    const unknown = late && !adapterQueueRejected(error);
    const text = `forge adapter ${operation} failed: ${commandError(error, "adapter", redactSecretValues, secretCut)}`;
    return unknown ? new QueueOutcomeUnknown(text) : new LandingRetry(text);
  }
  if (error instanceof TimeoutExpired)
    return new PyValueError(`forge adapter ${operation} timed out`);
  return new PyValueError(`check the forge adapter's ${operation} operation before retrying`);
}

/** Runs `adapter` for `operation`: a read or status returns its JSON, a queue or merge null. */
export function runExecutableAdapter(
  ctx: GhContext,
  adapter: unknown,
  operation: string,
  request: PyObject,
  current: PyObject | null,
  options: AdapterOptions = {},
): PyJson {
  let timeout = options.timeout;
  if (options.deadline !== undefined) {
    const left = options.deadline - ctx.clock.monotonic();
    if (left <= 0) {
      if (operation === "queue" || operation === "merge")
        throw pendingHold(current, options.pendingChecks ?? []);
      throw new PyValueError(`forge adapter ${operation} timed out`);
    }
    timeout = capped(left, timeout);
  }
  try {
    if (typeof adapter !== "string")
      throw new PyTypeError("expected str, bytes or os.PathLike object");
    const file = adapterPath(adapter);
    checkArgv([file]);
    const launch = ctx.probe(file, ctx.cwd);
    if (launch === "unsure")
      throw new Defer("node hands this adapter to /bin/sh, and Python does not");
    const input = new TextEncoder().encode(pyDumps(request));
    const stdout = spawned(ctx, { file, args: [], input }, timeout, ctx.env);
    return operation === "read" || operation === "status" ? pyJsonLoads(stdout, false, true) : null;
  } catch (error) {
    throw adapterError(error, operation, current, options);
  }
}
