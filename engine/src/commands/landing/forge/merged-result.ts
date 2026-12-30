// `_merged_result_check` (orch_landing_preflight, cases.md F17): the configured check on a clean
// checkout of the merged tree. git runs through `Exec` with Python's environment; the check writes
// to a pipe whose last bytes a reader keeps, so a synchronous run returns at its exit as Python's
// reader does (Q6), and what still holds that pipe are the leftovers (D3: those warnings may
// differ, the result cannot). Where node would spawn, decode or clean up otherwise, the run defers.
import { resolve } from "node:path";

import type { Exec } from "../../../core/git-exec.ts";
import { splitLines, strip } from "../../../core/yaml.ts";
import { pythonRegex } from "../../../parity/regex.ts";
import { Defer } from "../../review/report-text.ts";
import type { MergedResultCheck } from "../ports.ts";
import { LandingInvariant } from "./errors.ts";
import { heldOutput, pyIsPrintable } from "./forge-text.ts";
import { launchOf } from "./gh.ts";
import type { Launch } from "./gh.ts";

/** `MERGED_RESULT_TIMEOUT`, the check's limit in seconds (each git run's is 60), and `_CHECK_TAIL`. */
const MERGED_RESULT_TIMEOUT = 300;
export const CHECK_TAIL = 8192;
const GIT_LIMIT = 60;
const TREE = pythonRegex(String.raw`^(?:[0-9a-f]{40}|[0-9a-f]{64})\Z`);
const INDEX = pythonRegex(String.raw`^(?:0|[1-9][0-9]*)\Z`);
const TIMEOUT = "merged-result: timeout";
const COULD_NOT_RUN = "merged-result: command not found or could not run";
const LEFTOVERS =
  "warning: The Merged-result check must not leave background processes behind. Edit the check to stop and wait for every process it starts.";
const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const replacing = new TextDecoder("utf-8", { ignoreBOM: true });
const empty = new Uint8Array();

/** The check: argv without a shell, stdin from /dev/null, stdout and stderr on one pipe at `output`. */
export interface CheckRequest {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** Whole milliseconds, then SIGKILL. */
  readonly timeoutMs: number;
  readonly output: string;
}
/** `status` is the exit code, or the negated signal number. */
export type CheckOutcome =
  | { readonly kind: "exit"; readonly status: number }
  | { readonly kind: "timeout" }
  | { readonly kind: "error" };
export interface Holder {
  readonly pid: number;
  readonly name: string;
}
export interface CheckRun {
  readonly outcome: CheckOutcome;
  /** The output's last `CHECK_TAIL` bytes. */
  readonly output: Uint8Array;
  /** Processes the check started that still hold its output once it exits; asked after the
   * deadline is read, as Python joins its observer last. */
  readonly holders: () => readonly Holder[];
}
/** `tempfile.TemporaryDirectory`: `make` is `mkdtemp(prefix)`, `remove` is its cleanup. */
export interface TempTree {
  make(prefix: string): string;
  mkdir(path: string): void;
  /** False when the tree stays after resetting its permissions. */
  remove(path: string): boolean;
}
export interface MergedResultPorts {
  readonly exec: Exec;
  readonly runCheck: (request: CheckRequest) => CheckRun;
  readonly tree: TempTree;
  /** `time.monotonic()`, the clock of the deadline. */
  readonly clock: () => number;
  /** `os.environ`. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The process's cwd: git runs there, and a relative TMPDIR starts there. */
  readonly cwd: string;
  readonly probe: (path: string, cwd: string) => Launch;
  readonly out: (line: string) => void;
}
export type MergedResultInput = Parameters<MergedResultCheck["run"]>[0];

/** A `TimeoutExpired`, `CalledProcessError` or `OSError` Python catches, as the line it prints. */
class Raised extends Error {}
type Done = { readonly cause: string; readonly output: Uint8Array } | null;

/** A text Popen passes as Python does: no NUL, no lone surrogate, no byte node decoded as U+FFFD. */
const passable = (text: string): boolean =>
  text.isWellFormed() && !text.includes("\0") && !text.includes("\ufffd");

/** `c if c.isprintable() else "?"` over the first `limit` characters; U+FFFD prints. */
const shown = (text: string, limit: number): string =>
  Array.from(text)
    .slice(0, limit)
    .map((char) => (pyIsPrintable(char) ? char : "?"))
    .join("");

/** `os.environ` as Python lists it; a variable Python passes or reads that node would pass or
 * order otherwise defers. */
function environment(ports: MergedResultPorts, names: readonly string[]): Map<string, string> {
  const environ = new Map<string, string>();
  for (const [name, value] of Object.entries(ports.env))
    if (value !== undefined) environ.set(name, value);
  for (const name of ["PATH", "LANG", "TMPDIR", "TEMP", "TMP", ...names]) {
    const value = environ.get(name);
    if (value === undefined) continue;
    if (!passable(name) || !passable(value) || (INDEX.test(name) && Number(name) < 2 ** 32 - 1))
      throw new Defer("node would pass or order this variable otherwise");
  }
  return environ;
}

/** `TemporaryDirectory(prefix="orch-merged-result-")` in gettempdir()'s first candidate. */
function makeDirectory(ports: MergedResultPorts, environ: ReadonlyMap<string, string>): string {
  const chosen = ["TMPDIR", "TEMP", "TMP"]
    .map((name) => environ.get(name))
    .find((dir) => dir !== undefined && dir !== "");
  const base = resolve(ports.cwd, chosen ?? "/tmp");
  try {
    return ports.tree.make(`${base === "/" ? "" : base}/orch-merged-result-`);
  } catch {
    throw new Defer("Python's gettempdir would try the next temporary directory");
  }
}

function mkdir(ports: MergedResultPorts, path: string): void {
  try {
    ports.tree.mkdir(path);
  } catch {
    throw new Raised(COULD_NOT_RUN);
  }
}

/** `git(*args)`: `git -C ROOT --no-replace-objects ARGS` with `env` under the deadline, as its
 * status and stdout. */
function gitRun(ports: MergedResultPorts, input: MergedResultInput, env: Record<string, string>) {
  return (args: readonly string[]): [number, string] => {
    const { deadline } = input;
    const left = deadline === null ? GIT_LIMIT : Math.min(deadline - ports.clock(), GIT_LIMIT);
    if (left <= 0) throw new Raised(TIMEOUT);
    if (launchOf(ports.probe, ports.cwd, env["PATH"], "git") !== "runs")
      throw new Raised(COULD_NOT_RUN);
    const outcome = ports.exec({
      file: "git",
      args: ["-C", input.root, "--no-replace-objects", ...args],
      cwd: ports.cwd,
      env,
      timeoutMs: Math.ceil(left * 1000),
      input: empty,
    });
    if (outcome.kind === "timeout") throw new Raised(TIMEOUT);
    if (outcome.kind === "error") {
      // subprocess.run raises OSError on spawn failure. Node-only limits such as ENOBUFS
      // have no equivalent, so do not turn them into a failed check.
      if (
        ["ENOENT", "EACCES", "EAGAIN", "E2BIG", "ENOTDIR"].some(
          (code) => outcome.message === "spawnSync git " + code,
        )
      )
        throw new Raised(COULD_NOT_RUN);
      throw new Defer("Python's OSError decides how git fails");
    }
    if (!Number.isInteger(outcome.status))
      throw new LandingInvariant("unknown merged-result process status");
    let stdout: string;
    try {
      stdout = strict.decode(outcome.stdout);
      strict.decode(outcome.stderr);
    } catch {
      throw new LandingInvariant("invalid UTF-8 from merged-result git");
    }
    return [outcome.status, stdout];
  };
}

/** `_run_check`: the cause, the output's tail and the leftovers. */
function runCheck(
  ports: MergedResultPorts,
  input: MergedResultInput,
  checkout: string,
  env: Record<string, string>,
  output: string,
): { cause: string; output: Uint8Array; holders: readonly Holder[] } {
  const now = ports.clock();
  const { deadline } = input;
  const limit =
    deadline === null ? MERGED_RESULT_TIMEOUT : Math.min(deadline - now, MERGED_RESULT_TIMEOUT);
  if (limit <= 0) return { cause: "timeout", output: empty, holders: [] };
  const stop = now + limit;
  const [file = "", ...args] = input.command;
  const launch = launchOf(ports.probe, checkout, env["PATH"], file);
  if (launch === "missing") return { cause: "command not found", output: empty, holders: [] };
  if (launch === "denied") throw new Raised(COULD_NOT_RUN);
  const timeoutMs = Math.max(1, Math.ceil((stop - ports.clock()) * 1000));
  const run = ports.runCheck({ file, args, cwd: checkout, env, timeoutMs, output });
  const { outcome } = run;
  if (outcome.kind === "error") throw new Defer("Python's OSError decides how the check fails");
  let skip = 0;
  while (skip < run.output.length && ((run.output[skip] ?? 0) & 0xc0) === 0x80) skip++;
  const tail = run.output.subarray(skip);
  const late = outcome.kind === "timeout" || ports.clock() > stop;
  const holders = run.holders();
  if (late) return { cause: "timeout", output: tail, holders };
  if (!Number.isInteger(outcome.status))
    throw new LandingInvariant("unknown merged-result process status");
  const cause = outcome.status < 0 ? `signal ${-outcome.status}` : `exit ${outcome.status}`;
  return { cause, output: tail, holders };
}

/** The `with TemporaryDirectory()` body: git, the check and its leftover warnings; null once it
 * printed why it failed. */
function body(
  ports: MergedResultPorts,
  input: MergedResultInput,
  environ: ReadonlyMap<string, string>,
  directory: string,
): Done {
  const copied = (names: readonly string[]) =>
    names.flatMap((name): [string, string][] => {
      const value = environ.get(name);
      return value === undefined ? [] : [[name, value]];
    });
  const checkout = `${directory}/checkout`;
  const index = `${directory}/index`;
  const own = { HOME: `${directory}/home`, TMPDIR: `${directory}/tmp`, GIT_INDEX_FILE: index };
  const env = { ...Object.fromEntries(copied(["PATH", "LANG"])), ...own };
  mkdir(ports, own.HOME);
  mkdir(ports, own.TMPDIR);
  const git = gitRun(ports, input, env);
  const failed = ([status, stdout]: [number, string]): string => {
    if (status === 0) return stdout;
    throw new Raised(`merged-result: git exit ${status}`);
  };
  const [status, stdout] = git(["merge-tree", "--write-tree", input.tip, input.head]);
  const tree = strip(stdout);
  if (status !== 0 || !TREE.test(tree)) {
    const merge = status === 1 ? "conflict" : `git exit ${status}`;
    ports.out(`merged-result: ${status === 0 ? "invalid merge tree" : merge}`);
    return null;
  }
  mkdir(ports, checkout);
  failed(git(["read-tree", tree]));
  failed(git(["checkout-index", "--all", `--prefix=${checkout}/`]));
  // `check_env`: the configured names the environment holds, then `env` without GIT_INDEX_FILE.
  const checkEnv = Object.fromEntries(
    [...copied(input.env), ...Object.entries(env)].filter(([name]) => name !== "GIT_INDEX_FILE"),
  );
  const run = runCheck(ports, input, checkout, checkEnv, `${directory}/output`);
  const holders = [...run.holders].sort((left, right) => left.pid - right.pid);
  for (const { pid, name } of holders)
    ports.out(`warning: Merged-result check left PID ${pid} (${shown(name, 120)}) running`);
  if (holders.length > 0) ports.out(LEFTOVERS);
  return { cause: run.cause, output: run.output };
}

/** `_merged_result_check(root, tip, head, command, env, deadline=...)`: whether the check passed.
 * A failed cleanup is an OSError even when the command passed. */
export const mergedResultCheck = (ports: MergedResultPorts, input: MergedResultInput): boolean =>
  heldOutput(ports.out, (out) => check({ ...ports, out }, input));

function check(ports: MergedResultPorts, input: MergedResultInput): boolean {
  if (input.command.length === 0) return false;
  for (const text of [...input.command, input.root, input.tip, input.head])
    if (!text.isWellFormed() || text.includes("\0"))
      throw new LandingInvariant("invalid merged-result argument");
  const environ = environment(ports, input.env);
  // Decide ambiguous launches before creating the tree. Relative check paths only exist
  // after checkout. Probe again at execution in case the filesystem changed.
  const path = environ.get("PATH");
  launchOf(ports.probe, ports.cwd, path, "git");
  const file = input.command[0] ?? "";
  if (
    file.startsWith("/") ||
    (!file.includes("/") && path?.split(":").every((dir) => dir.startsWith("/")) === true)
  )
    launchOf(ports.probe, ports.cwd, path, file);
  const directory = makeDirectory(ports, environ);
  let done: Done;
  try {
    done = body(ports, input, environ, directory);
  } catch (error) {
    if (!(error instanceof Raised)) {
      ports.tree.remove(directory);
      throw error;
    }
    // Python prints it after the cleanup, which only a defer would interrupt here.
    ports.out(error.message);
    done = null;
  }
  if (!ports.tree.remove(directory)) {
    ports.out(COULD_NOT_RUN);
    return false;
  }
  if (done === null) return false;
  if (done.cause === "exit 0") return true;
  for (const line of splitLines(replacing.decode(done.output)).slice(-3))
    ports.out(`merged-result: ${shown(line, 200)}`);
  ports.out(`merged-result: ${done.cause}`);
  return false;
}

/** The `MergedResultCheck` port over `ports`. */
export function mergedResult(ports: MergedResultPorts): MergedResultCheck {
  return { run: (input) => mergedResultCheck(ports, input) };
}
