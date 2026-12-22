// The gh transport of the GitHub landing adapter (orch_landing `_gh`, `_graphql`): each run goes
// through the `Exec` port, its output is decoded as a Python text-mode pipe decodes it, and each
// failure raises the exception `subprocess.run(..., check=True)` raises.
import type { Exec } from "../../../core/git-exec.ts";
import { pythonRegex } from "../../../parity/regex.ts";
import { Defer } from "../../review/report-text.ts";
import { isPartialData } from "./classify.ts";
import {
  CalledProcessError,
  GraphQLRejection,
  PyOSError,
  PyTypeError,
  PyUnicodeError,
  PyValueError,
  QueueOutcomeUnknown,
  TimeoutExpired,
} from "./errors.ts";
import { forgeMessage, singleLine } from "./forge-text.ts";
import { isDict, isList, PyFloat, pyJsonLoads } from "./py-json.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import { at, pyStr } from "./py-value.ts";

/** `time.monotonic()`: seconds, as a float. */
export interface Clock {
  monotonic(): number;
}

/** What a gh run needs: the spawn port, the clock deadlines read, and the caller's cwd and env. */
export interface GhContext {
  exec: Exec;
  clock: Clock;
  cwd: string;
  env: Readonly<Record<string, string>>;
}

/** A Python int (`number`) or float number of seconds. */
export type Seconds = number | PyFloat;

export interface GhOptions {
  timeout?: Seconds | undefined;
  /** A `time.monotonic()` reading; no run starts after it. */
  deadline?: number | undefined;
}

const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
// The errno names node reports for a failed spawn, and the strerror Python's OSError carries.
// Node runs a file without a shebang through /bin/sh (execvp), so it never reports ENOEXEC.
const STRERROR = new Map([
  ["ENOENT", "No such file or directory"],
  ["EACCES", "Permission denied"],
]);
const SPAWN_CODE = pythonRegex(" (E[A-Z0-9]+)\\Z");

const secondsOf = (value: Seconds): number => (value instanceof PyFloat ? value.value : value);

/** The timeout under a deadline `left` seconds away: Python's `min(left, timeout)`. */
export const capped = (left: number, timeout: Seconds | undefined): Seconds =>
  timeout !== undefined && secondsOf(timeout) < left ? timeout : new PyFloat(left);

/** Strict UTF-8 (a bad byte raises `UnicodeDecodeError`), then universal newlines. */
function decode(bytes: Uint8Array): string {
  let text: string;
  try {
    text = strict.decode(bytes);
  } catch {
    throw new PyUnicodeError("'utf-8' codec can't decode the gh output");
  }
  return text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

/** `subprocess.run(["gh", *args], capture_output=True, check=True, encoding="utf-8", timeout=...)`. */
export function run(
  ctx: GhContext,
  args: readonly string[],
  timeout: Seconds | undefined,
  env: Readonly<Record<string, string>> = ctx.env,
): string {
  for (const arg of args) {
    if (!arg.isWellFormed()) throw new Defer("Python's filesystem encoding decides this argument");
    if (arg.includes("\0")) throw new PyValueError("embedded null byte");
  }
  const seconds = timeout === undefined ? undefined : secondsOf(timeout);
  const outcome = ctx.exec({
    file: "gh",
    args,
    cwd: ctx.cwd,
    env,
    timeoutMs: seconds === undefined ? undefined : Math.max(1, Math.ceil(seconds * 1000)),
    input: new Uint8Array(),
  });
  if (outcome.kind === "timeout") throw new TimeoutExpired(timeout ?? 0);
  if (outcome.kind === "error") {
    const strerror = STRERROR.get(SPAWN_CODE.exec(outcome.message)?.[1] ?? "");
    if (strerror === undefined) throw new Defer(`Python's OSError decides: ${outcome.message}`);
    throw new PyOSError(strerror);
  }
  const stdout = decode(outcome.stdout);
  const stderr = decode(outcome.stderr);
  if (outcome.status !== 0) throw new CalledProcessError(outcome.status, stdout, stderr);
  return stdout;
}

/** `_gh`: `gh api --hostname HOST ARGS`, its stdout read as one JSON object. */
export function gh(
  ctx: GhContext,
  host: string,
  args: readonly string[],
  options: GhOptions = {},
): PyObject {
  let timeout = options.timeout;
  if (options.deadline !== undefined) {
    const left = options.deadline - ctx.clock.monotonic();
    if (left <= 0) throw new TimeoutExpired(0);
    timeout = capped(left, timeout);
  }
  const data = pyJsonLoads(run(ctx, ["api", "--hostname", host, ...args], timeout), true);
  if (!isDict(data)) throw new PyTypeError("expected a GitHub JSON object");
  return data;
}

/** A GraphQL variable: ints and bools go as `-F` (typed), anything else as `-f` (a string). */
export type Variables = readonly (readonly [string, PyJson])[];

/** `_graphql`: one request; GraphQL `errors` become the rejection or unknown outcome Python raises. */
export function graphql(
  ctx: GhContext,
  host: string,
  query: string,
  variables: Variables,
  options: GhOptions & { exposeErrors?: boolean } = {},
): PyJson {
  const args = ["graphql", "-f", `query=${query}`];
  for (const [key, value] of variables)
    args.push(
      typeof value === "number" || typeof value === "boolean" ? "-F" : "-f",
      `${key}=${pyStr(value)}`,
    );
  const response = gh(ctx, host, args, options);
  if (!response.has("errors")) return at(response, "data");
  if (options.exposeErrors !== true)
    throw new GraphQLRejection("check GitHub GraphQL access and rerun land-check");
  const errors = response.get("errors");
  const messages = isList(errors)
    ? errors.map((error) => (isDict(error) ? error.get("message") : null))
    : [];
  const texts = messages.filter((message) => typeof message === "string");
  const display = forgeMessage(texts.join("; "));
  if (
    isPartialData(response.get("data")) ||
    display === "" ||
    texts.length !== messages.length ||
    texts.some((message) => (singleLine(message) ?? "") === "")
  )
    throw new QueueOutcomeUnknown(display === "" ? "GitHub returned GraphQL errors" : display);
  const [first] = texts;
  throw new GraphQLRejection(
    texts.length === 1 && first !== undefined ? first : display,
    texts.length === 1,
  );
}
