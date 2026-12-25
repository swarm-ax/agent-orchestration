// #617 twin replay T2: each call runs once on Python and once on the engine, each in its own box
// over its own copy, and gets one verdict: answered equal, deferred without writing, deferred but
// wrote, diverged, or not reproducible. A call the engine answered otherwise runs on Python once
// more, over a third copy from the same start, unless its first run was cut; when every difference
// is a mark Python's two runs show otherwise, the call is not reproducible rather than diverged.
// The second run's later window normalizes only that run. `--now` is pinned to
// one instant where the form takes it; elsewhere the call's window lets the normalizer hide its
// times. After each call the other copies are made Python's again on the touched paths, so every
// call starts from equal copies. The work folder goes away. Both sides run with `AO_NO_DAEMON=1`,
// so neither asks the real daemon, and real folders behind links are copied and covered at the
// folders they lead to. The engine side runs on Node, or as the native binary given. The binary
// gets, as the launcher would name it, a copy of the skill folder around `orch` whose
// `scripts/orch.py` only exits 97, so a call it hands to Python is deferred.
import { cpSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";

import { isWriteGuardOutput } from "../write-guard.ts";
import { bwrapWorks, inBox, REFUSAL, type Copy, type Ran, type Real } from "./box.ts";
import { compareCall, type Difference, type Side } from "./compare.ts";
import { removeWorkdir, resync, workdir } from "./copies.ts";
import { ENGINE_CALL } from "./engine-call.ts";
import { uuids, type Window } from "./normalize.ts";
import { same, snapshot, touched, type Tree } from "./tree.ts";

export interface Call {
  readonly argv: readonly string[];
  readonly cwd: string;
}

export type Verdict =
  | "answered equal"
  | "deferred without writing"
  | "deferred but wrote"
  | "diverged"
  | "no working folder"
  | "not reproducible";

/** One call's result. It names paths and lines, never a value. */
export interface Row {
  readonly command: string;
  readonly verdict: Verdict;
  /** The form takes `--now`, so both sides ran at the replay's instant. */
  readonly pinned: boolean;
  /** How many paths Python's run touched in its copy. */
  readonly wrote: number;
  /** Python ran the call a second time, from the same start. */
  readonly reran: boolean;
  readonly differences: readonly Difference[];
}

export interface ReplayOptions {
  readonly real: Real;
  /** The environment both sides run with; the engine's adds `AO_ENGINE=ts`. */
  readonly env: Readonly<Record<string, string>>;
  /** The instant every form that takes `--now` gets. */
  readonly now: string;
  /** Where the work folder is made. */
  readonly scratch: string;
  /** Python's `orch.py`. */
  readonly orch: string;
  /** The engine side's command, the call's arguments added as JSON; `engine-call.ts` by default. */
  readonly engine?: readonly string[];
  /** The native binary to run as the engine side instead, the call's arguments added as they are;
   *  `orch` must then sit in a skill folder's `scripts`. */
  readonly native?: string;
  readonly timeoutMs?: number;
}

/** What `engine-call.ts` prints. */
export interface EngineOutput {
  readonly deferred: boolean;
  readonly exit: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** `engine-call.ts`'s output, or undefined when it is not in that shape. */
export function engineOutput(text: string): EngineOutput | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const { deferred, exit, stdout, stderr } = value as Record<string, unknown>;
  if (typeof deferred !== "boolean" || typeof stdout !== "string" || typeof stderr !== "string")
    return undefined;
  if (deferred ? exit !== null : typeof exit !== "number") return undefined;
  return { deferred, exit: exit as number | null, stdout, stderr };
}

/** The native binary's run as `engine-call.ts` would print it. Exit 97 with no output is the stub
 *  `orch.py`; a run its box never started or cut at its time limit, like a cut `engine-call.ts`,
 *  gives no answer, and so does a 97 after the binary printed. */
function nativeOutput({ exit, stdout, stderr, started }: Ran): EngineOutput | undefined {
  if (!started) return undefined;
  if (exit === 97)
    return stdout === "" && stderr === ""
      ? { deferred: true, exit: null, stdout: "", stderr: "" }
      : undefined;
  return { deferred: false, exit, stdout, stderr };
}

/** Whether `orch.py <command> --now` failed for want of the option's value. */
export const acceptsNow = (stderr: string): boolean =>
  stderr.includes("argument --now: expected one argument");

/** The call's arguments, with `--now <now>` added where the form takes it and the call has none. */
export function pinNow(argv: readonly string[], takes: boolean, now: string): string[] {
  const given = argv.some((arg) => arg === "--now" || arg.startsWith("--now="));
  return takes && !given ? [...argv, "--now", now] : [...argv];
}

/** The verdict from the engine's output, whether its copy stayed as it was, and the comparison. */
export function verdictOf(
  engine: EngineOutput | undefined,
  unchanged: boolean,
  compared: (answered: EngineOutput) => readonly Difference[],
): { verdict: Verdict; differences: readonly Difference[] } {
  if (engine === undefined) return { verdict: "diverged", differences: [{ where: "exit" }] };
  if (isWriteGuardOutput(engine.stderr)) return { verdict: "deferred but wrote", differences: [] };
  if (engine.deferred)
    return {
      verdict: unchanged ? "deferred without writing" : "deferred but wrote",
      differences: [],
    };
  const differences = compared(engine);
  return { verdict: differences.length === 0 ? "answered equal" : "diverged", differences };
}

/** The window from `start` to now, for Python's second run; null where `--now` is pinned. */
const since = (window: Window | null, start: number): Window | null =>
  window && { start, end: Date.now() };

/** Adds the UUIDs in the files at `paths` of `tree` to `ids`: the ones a later call finds. */
function addIds(ids: Set<string>, root: string, tree: Tree, paths: Iterable<string>): void {
  for (const path of paths)
    if (tree.get(path)?.kind === "file")
      for (const id of uuids(readFileSync(join(root, path), "latin1"))) ids.add(id);
}

/** Replays `calls` in order; it refuses before copying anything when bwrap cannot run. */
export function replay(calls: readonly Call[], options: ReplayOptions): Row[] {
  if (!bwrapWorks()) throw new Error(REFUSAL);
  const resolved = (path: string) => (existsSync(path) ? realpathSync(path) : path);
  const real = { config: resolved(options.real.config), state: resolved(options.real.state) };
  const work = workdir(real, options.scratch);
  const limit = options.timeoutMs ?? 60_000;
  const stub = join(work.engine.tmp, "skill", "scripts", "orch.py");
  try {
    if (options.native !== undefined) {
      cpSync(dirname(dirname(options.orch)), join(work.engine.tmp, "skill"), { recursive: true });
      writeFileSync(stub, "import sys\nsys.exit(97)\n");
    }
    let python = snapshot(work.python.root);
    let engine = snapshot(work.engine.root);
    const ids = new Set(uuids(Object.values(options.env).join("\n")));
    addIds(ids, work.python.root, python, python.keys());
    const takes = new Map<string, boolean>();
    const rows: Row[] = [];
    for (const { argv: words, cwd } of calls) {
      const command = words[0] ?? "";
      const unreached = {
        command,
        verdict: "no working folder",
        pinned: false,
        wrote: 0,
        reran: false,
      } as const;
      if (!existsSync(cwd)) {
        rows.push({ ...unreached, differences: [] });
        continue;
      }
      const run = (copy: Copy, line: readonly string[], env = options.env) =>
        inBox(copy, real, { cwd, env: { ...env, AO_NO_DAEMON: "1" }, command: line, words }, limit);
      // Every Python run is told it was handed off, so orch.py never hands a call to the engine.
      const onPython = (argv: readonly string[], copy = work.python) =>
        run(copy, ["python3", "-I", options.orch, ...argv], {
          ...options.env,
          _AO_HANDED_OFF: "1",
        });
      // argparse refuses the probe before the command runs, so it writes nothing.
      let pinned = takes.get(command);
      if (pinned === undefined) {
        pinned = acceptsNow(onPython([command, "--now"]).stderr);
        takes.set(command, pinned);
      }
      const argv = pinNow(words, pinned, options.now);
      for (const id of uuids(argv.join("\n"))) ids.add(id);
      const start = Date.now();
      const ran = onPython(argv);
      // A box that never started Python (its folder is not in the box) leaves nothing to compare.
      if (!ran.started && ran.exit !== -1) {
        rows.push({ ...unreached, differences: [] });
        continue;
      }
      const pythonAfter = snapshot(work.python.root, python);
      const env = { ...options.env, AO_ENGINE: "ts" };
      const line = [...(options.engine ?? [process.execPath, ENGINE_CALL]), JSON.stringify(argv)];
      const output =
        options.native === undefined
          ? engineOutput(run(work.engine, line, env).stdout)
          : nativeOutput(
              run(work.engine, [options.native, ...argv], { ...env, AO_PYTHON_CLI: stub }),
            );
      const window = pinned ? null : { start, end: Date.now() };
      const engineAfter = snapshot(work.engine.root, engine);
      const ours = { root: work.python.root, before: python, after: pythonAfter, ...ran };
      const theirs = ({ stdout, stderr, exit }: EngineOutput): Side => ({
        root: work.engine.root,
        before: engine,
        after: engineAfter,
        stdout,
        stderr,
        exit: exit ?? -1,
      });
      let result = verdictOf(output, same(engine, engineAfter), (answered) =>
        compareCall(ours, theirs(answered), window, ids),
      );
      let again: string[] = [];
      // A first run cut tells nothing about what Python repeats, so its divergence stands.
      const reran = result.verdict === "diverged" && output?.deferred === false && ran.started;
      if (reran) {
        const rerun = onPython(argv, work.again);
        const after = snapshot(work.again.root);
        again = touched(python, after);
        const steady = { root: work.again.root, before: python, after, ...rerun };
        // A second run cut or never started tells nothing about what Python repeats.
        const left = compareCall(ours, theirs(output), window, ids, steady, since(window, start));
        if (rerun.started && left.length === 0)
          result = { verdict: "not reproducible", differences: result.differences };
      }
      const wrote = touched(python, pythonAfter);
      resync(work.python.root, work.engine.root, [
        ...new Set([...wrote, ...touched(engine, engineAfter)]),
      ]);
      resync(work.python.root, work.again.root, [...new Set([...wrote, ...again])]);
      addIds(ids, work.python.root, pythonAfter, wrote);
      rows.push({ command, ...result, pinned, wrote: wrote.length, reran });
      python = pythonAfter;
      engine = snapshot(work.engine.root, engineAfter);
    }
    return rows;
  } finally {
    removeWorkdir(work);
  }
}
