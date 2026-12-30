// The gh transport of the GitHub landing adapter (orch_landing `_gh`, `_graphql`) over the `Exec`
// port: output decodes as a Python text pipe does, and each failure raises what `subprocess.run`
// raises. A gh run defers where node would start another program, feed it other input, or
// differ. The executable adapter shares the argv check and the run itself (`spawned`).
import type { Exec } from "../../../core/git-exec.ts";
import { pythonRegex } from "../../../parity/regex.ts";
import { Defer } from "../../review/report-text.ts";
import { isPartialData } from "./classify.ts";
import {
  CalledProcessError,
  GraphQLRejection,
  ForgeEncodingError,
  PyOSError,
  PyTypeError,
  PyUnicodeError,
  PyValueError,
  QueueOutcomeUnknown,
  TimeoutExpired,
} from "./errors.ts";
import { forgeMessage, singleLine } from "./forge-text.ts";
import { isDict, isList, PyFloat, PyInt, pyJsonLoads } from "./py-json.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import { at, pyStr } from "./py-value.ts";

/** `time.monotonic()`: seconds, as a float. */
export interface Clock {
  monotonic(): number;
}

/** `execve` on gh at a PATH candidate; `unsure` may be ENOEXEC, which only node hands to sh. */
export type Launch = "runs" | "missing" | "denied" | "unsure";

/** What a gh run needs: the spawn port, the clock deadlines read, and the caller's cwd and env. */
export interface GhContext {
  exec: Exec;
  clock: Clock;
  /** Sorts gh at a PATH candidate, relative to `cwd`; `probeGh` reads the file. */
  probe: (path: string, cwd: string) => Launch;
  /** Whether gh reads an input file alike under both engines; `plainFile` checks it. */
  plain: (path: string, cwd: string) => boolean;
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
// The errno names node reports for a failed spawn (never ENOEXEC: it runs /bin/sh), and the
// strerror Python's OSError carries.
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
export function decode(bytes: Uint8Array): string {
  let text: string;
  try {
    text = strict.decode(bytes);
  } catch {
    throw new PyUnicodeError("'utf-8' codec can't decode the gh output");
  }
  return text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}

/** How Python's `_execute_child` and node's spawn run `file`: a path as it is, a name at each PATH
 * entry in turn. The first candidate that runs runs, else `denied` (EACCES) wins over `missing`
 * (ENOENT); a doubt defers unless it comes after a candidate that runs. */
export function launchOf(
  probe: GhContext["probe"],
  cwd: string,
  path: string | undefined,
  file: string,
): "runs" | "missing" | "denied" {
  if (path === undefined) throw new Defer(`node and Python search other default paths for ${file}`);
  const dirs = file.includes("/") ? [""] : path.split(":");
  let denied = false;
  for (const dir of dirs) {
    const candidate = dir === "" || dir.endsWith("/") ? `${dir}${file}` : `${dir}/${file}`;
    const launch = candidate === "" ? "missing" : probe(candidate, cwd);
    if (launch === "runs") return launch;
    if (launch === "unsure")
      throw new Defer(`node hands this ${file} to /bin/sh, and Python skips it`);
    denied ||= launch === "denied";
  }
  return denied ? "denied" : "missing";
}

/** The file gh reads for an argument (`--input FILE`, `--input=FILE`, `KEY=@FILE`); `-` is stdin. */
function operand(arg: string, previous: string | undefined): string | undefined {
  if (previous === "--input") return arg;
  if (arg.startsWith("--input=")) return arg.slice(8);
  const field = arg.indexOf("=@");
  return field < 0 ? undefined : arg.slice(field + 2);
}

/** The argv checks `fork_exec` makes before it spawns: Python's filesystem encoding, then NUL. */
export function checkArgv(args: readonly string[]): void {
  for (const arg of args) {
    if (!arg.isWellFormed()) throw new ForgeEncodingError("invalid Unicode in forge arguments");
    if (arg.includes("\0")) throw new PyValueError("embedded null byte");
  }
}

/** `subprocess.run([file, *args], input=..., capture_output=True, check=True, encoding="utf-8",
 * timeout=...)` once the argv passed its checks: what Python raises for the spawn's outcome. */
export function spawned(
  ctx: GhContext,
  program: { file: string; args: readonly string[]; input: Uint8Array },
  timeout: Seconds | undefined,
  env: Readonly<Record<string, string>>,
): string {
  const seconds = timeout === undefined ? undefined : secondsOf(timeout);
  // CPython starts the program and times out before reading it, or raises OSError if it cannot start.
  if (seconds !== undefined && seconds <= 0) throw new Defer("only a spawn decides this timeout");
  const outcome = ctx.exec({
    file: program.file,
    args: program.args,
    cwd: ctx.cwd,
    env,
    timeoutMs: seconds === undefined ? undefined : Math.ceil(seconds * 1000),
    input: program.input,
  });
  if (outcome.kind === "timeout") throw new TimeoutExpired(timeout ?? 0);
  if (outcome.kind === "error") {
    const strerror = STRERROR.get(SPAWN_CODE.exec(outcome.message)?.[1] ?? "");
    if (strerror === undefined) throw new Defer(`Python's OSError decides: ${outcome.message}`);
    throw new PyOSError(strerror);
  }
  if (!Number.isInteger(outcome.status)) throw new Defer("Python numbers this signal; node cannot");
  const stdout = decode(outcome.stdout);
  const stderr = decode(outcome.stderr);
  if (outcome.status !== 0) throw new CalledProcessError(outcome.status, stdout, stderr);
  return stdout;
}

/** `subprocess.run(["gh", *args], capture_output=True, check=True, encoding="utf-8", timeout=...)`. */
export function run(
  ctx: GhContext,
  args: readonly string[],
  timeout: Seconds | undefined,
  env: Readonly<Record<string, string>> = ctx.env,
): string {
  checkArgv(args);
  const files = args.map((arg, index) => operand(arg, args[index - 1]));
  if (files.some((file) => file === "-" || (file !== undefined && !ctx.plain(file, ctx.cwd))))
    throw new Defer("gh would read stdin (Python's, an empty pipe here) or an unstable file");
  launchOf(ctx.probe, ctx.cwd, env["PATH"], "gh");
  return spawned(ctx, { file: "gh", args, input: new Uint8Array() }, timeout, env);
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
  const data = pyJsonLoads(run(ctx, ["api", "--hostname", host, ...args], timeout), true, true);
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
      typeof value === "number" || typeof value === "boolean" || value instanceof PyInt
        ? "-F"
        : "-f",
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
