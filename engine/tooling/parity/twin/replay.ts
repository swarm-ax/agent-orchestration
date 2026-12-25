// #617 twin replay T2: each call runs once on Python and once on the engine, each in its own box
// over its own copy, and gets one verdict: answered equal, deferred without writing, deferred but
// wrote, diverged, not reproducible, or equal on Python's turn. A call the engine answered
// otherwise runs on Python once
// more, over a third copy from the same start, unless its first run was cut; when every difference
// is a mark Python's two runs show otherwise, the call is not reproducible rather than diverged.
// The second run's later window normalizes only that run. `--now` is pinned to
// one instant where the form takes it; elsewhere the call's window lets the normalizer hide its
// times. After each call the other copies are made Python's again on the touched paths, so every
// call starts from equal copies. Both sides name the default assets file, so a ledger write that
// `--now` alone would skip happens on the copies. On a chain the engine's copy is never made
// Python's again: Python runs on it on every other call, and after each call the engine hands
// over, so each engine reads what the other wrote, and an id either side showed or wrote in an
// earlier call, in a name or a link's target too, counts as found. The time each side takes is
// summed by phase and given after each call, with how many runs were cut. The work folder goes
// away. Both sides run with `AO_NO_DAEMON=1`,
// so neither asks the real daemon, and real folders behind links are copied and covered at the
// folders they lead to. The engine side runs on Node, or as the native binary given. The binary
// gets, as the launcher would name it, a copy of the skill folder around `orch` whose
// `scripts/orch.py` only exits 97, so a call it hands to Python is deferred.
import {
  cpSync,
  existsSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";

import { isWriteGuardOutput } from "../write-guard.ts";
import { bwrapWorks, inBox, REFUSAL, type Copy, type Ran, type Real } from "./box.ts";
import { compareCall, type Difference, type Side } from "./compare.ts";
import { removeWorkdir, resync, workdir, type Workdir } from "./copies.ts";
import { ENGINE_CALL } from "./engine-call.ts";
import type { Window } from "./normalize.ts";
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
  | "not reproducible"
  | "equal on Python's turn";

/** Where a replay's time goes: Python's runs, the engine side's, Python's second runs, the rest. */
export type Phase = "python" | "engine" | "again" | "rest";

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
  /** Keep each copy for the whole sequence: Python runs on the engine's copy on every other call,
   *  and after each call the engine hands over. */
  readonly chain?: boolean;
  /** Told after each call how many are done, the milliseconds spent so far by phase, and how many
   *  runs were cut at the time limit or by a signal. */
  readonly progress?: (done: number, spent: Readonly<Record<Phase, number>>, cut: number) => void;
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

/** The verdict from the engine's output, whether its copy stayed as it was, and the comparison. On a
 *  chain, `handed` says that the output is Python's on the engine's copy, after the engine deferred
 *  or on Python's turn. */
export function verdictOf(
  engine: EngineOutput | undefined,
  unchanged: boolean,
  compared: (answered: EngineOutput) => readonly Difference[],
  handed?: "deferred" | "turn",
): { verdict: Verdict; differences: readonly Difference[] } {
  if (handed === "deferred" && !unchanged)
    return { verdict: "deferred but wrote", differences: [] };
  if (engine === undefined) return { verdict: "diverged", differences: [{ where: "exit" }] };
  if (isWriteGuardOutput(engine.stderr)) return { verdict: "deferred but wrote", differences: [] };
  if (engine.deferred)
    return {
      verdict: unchanged ? "deferred without writing" : "deferred but wrote",
      differences: [],
    };
  const differences = compared(engine);
  const equal = { deferred: "deferred without writing", turn: "equal on Python's turn" } as const;
  const verdict = differences.length > 0 ? "diverged" : handed ? equal[handed] : "answered equal";
  return { verdict, differences };
}

/** The window from `start` to now, for Python's second run; null where `--now` is pinned. */
const since = (window: Window | null, start: number): Window | null =>
  window && { start, end: Date.now() };

const FOUND = /[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/giu;
/** The UUIDs in `text`, in lower case, by a pattern with no boundary: in a name, a link's target or
 *  a binary file an id may sit next to `_`, a letter or a hex digit, where the normalizer's word
 *  boundaries see none. A found id only keeps its value, so finding more only makes calls differ. */
const found = (text: string): string[] => [...text.matchAll(FOUND)].map(([id]) => id.toLowerCase());

/** Adds the UUIDs in `paths` of `tree`, in their files and in their links' targets to `ids`: the
 *  ones a later call finds. A link is read, never followed. */
function addIds(ids: Set<string>, root: string, tree: Tree, paths: Iterable<string>): void {
  for (const path of paths) {
    const [kind, full] = [tree.get(path)?.kind, join(root, path)];
    const link = () => (kind === "link" ? readlinkSync(full) : "");
    const held = kind === "file" ? readFileSync(full, "latin1") : link();
    for (const id of found(`${path}\n${held}`)) ids.add(id);
  }
}

/** Adds to `ids` the UUIDs each of `sides` showed or wrote: on a chain, where no copy is made the
 *  other's again, a later call finds them. */
export function remember(ids: Set<string>, sides: readonly Side[]): void {
  for (const { root, before, after, stdout, stderr } of sides) {
    addIds(ids, root, after, touched(before, after));
    for (const id of found(`${stdout}\n${stderr}`)) ids.add(id);
  }
}

interface State {
  readonly options: ReplayOptions;
  readonly real: Real;
  readonly work: Workdir;
  readonly env: Readonly<Record<string, string>>;
  readonly limit: number;
  readonly stub: string;
  readonly ids: Set<string>;
  readonly takes: Map<string, boolean>;
  readonly chain: boolean;
  readonly spent: Record<Phase, number>;
  python: Tree;
  engine: Tree;
  /** How many calls ran so far. */
  turns: number;
  /** How many runs bwrap did not see end, with no exit: cut at the time limit or by a signal. */
  cut: number;
}

type Runner = (copy: Copy, line: readonly string[], env?: Readonly<Record<string, string>>) => Ran;

function timed<T>(state: State, phase: Phase, work: () => T): T {
  const start = performance.now();
  try {
    return work();
  } finally {
    state.spent[phase] += performance.now() - start;
  }
}

/** The engine side's answer in its box: `engine-call.ts`'s, or the native binary's. */
function engineAnswer(state: State, run: Runner, argv: readonly string[]) {
  const env = { ...state.env, AO_ENGINE: "ts" };
  const native = state.options.native;
  if (native !== undefined)
    return nativeOutput(
      run(state.work.engine, [native, ...argv], { ...env, AO_PYTHON_CLI: state.stub }),
    );
  const line = [...(state.options.engine ?? [process.execPath, ENGINE_CALL]), JSON.stringify(argv)];
  return engineOutput(run(state.work.engine, line, env).stdout);
}

/** Python's run as an answer; none when its box did not see it end. */
const answerOf = ({ started, exit, stdout, stderr }: Ran): EngineOutput | undefined =>
  started ? { deferred: false, exit, stdout, stderr } : undefined;

type OnPython = (copy: Copy, argv: readonly string[]) => Ran;

/** The engine side's run of `argv`: its answer, its copy after, whether the engine left that copy
 *  as it was, and, on a chain, why Python answered on that copy instead. */
function engineSide(state: State, run: Runner, onPython: OnPython, argv: readonly string[]) {
  const copy = state.work.engine;
  const turn = state.chain && state.turns++ % 2 === 1;
  let output = turn ? undefined : timed(state, "engine", () => engineAnswer(state, run, argv));
  let after = snapshot(copy.root, state.engine);
  const unchanged = same(state.engine, after);
  const deferred = state.chain && output?.deferred === true;
  const handed = turn ? "turn" : deferred ? "deferred" : undefined;
  if (handed !== undefined) {
    output = answerOf(timed(state, "engine", () => onPython(copy, argv)));
    after = snapshot(copy.root, after);
  }
  return { output, after, unchanged, handed } as const;
}

/** Python's second run of `argv` on the third copy: the paths it touched, and the differences that
 *  stand once a mark Python's two runs show otherwise is excused; none when it was cut or never
 *  started, as such a run tells nothing about what Python repeats. */
function secondRun(
  state: State,
  onPython: OnPython,
  argv: readonly string[],
  compared: (again: Side) => Difference[],
) {
  const rerun = timed(state, "again", () => onPython(state.work.again, argv));
  const after = snapshot(state.work.again.root);
  const steady = { root: state.work.again.root, before: state.python, after, ...rerun };
  return {
    touched: touched(state.python, after),
    left: rerun.started ? compared(steady) : undefined,
  };
}

/** One call's row; it leaves the copies ready for the next call. */
function replayCall(state: State, { argv: words, cwd }: Call): Row {
  const { options, work, ids } = state;
  const command = words[0] ?? "";
  const unreached = {
    command,
    verdict: "no working folder",
    pinned: false,
    wrote: 0,
    reran: false,
  } as const;
  if (!existsSync(cwd)) return { ...unreached, differences: [] };
  const run: Runner = (copy, line, env = state.env) => {
    const call = { cwd, env: { ...env, AO_NO_DAEMON: "1" }, command: line, words };
    const ran = inBox(copy, state.real, call, state.limit);
    if (!ran.started && ran.exit === -1) state.cut++;
    return ran;
  };
  // Every Python run is told it was handed off, so orch.py never hands a call to the engine.
  const onPython: OnPython = (copy, argv) =>
    run(copy, ["python3", "-I", options.orch, ...argv], { ...state.env, _AO_HANDED_OFF: "1" });
  // argparse refuses the probe before the command runs, so it writes nothing.
  let pinned = state.takes.get(command);
  if (pinned === undefined) {
    pinned = acceptsNow(onPython(work.python, [command, "--now"]).stderr);
    state.takes.set(command, pinned);
  }
  const argv = pinNow(words, pinned, options.now);
  for (const id of found([cwd, ...argv].join("\n"))) ids.add(id);
  const start = Date.now();
  const ran = timed(state, "python", () => onPython(work.python, argv));
  // A box that never started Python (its folder is not in the box) leaves nothing to compare.
  if (!ran.started && ran.exit !== -1) return { ...unreached, differences: [] };
  const pythonAfter = snapshot(work.python.root, state.python);
  const { output, after: engineAfter, unchanged, handed } = engineSide(state, run, onPython, argv);
  const window = pinned ? null : { start, end: Date.now() };
  const ours = { root: work.python.root, before: state.python, after: pythonAfter, ...ran };
  const theirs = ({ stdout, stderr, exit }: EngineOutput): Side => ({
    root: work.engine.root,
    before: state.engine,
    after: engineAfter,
    stdout,
    stderr,
    exit: exit ?? -1,
  });
  const compared = (answered: EngineOutput) => compareCall(ours, theirs(answered), window, ids);
  let result = verdictOf(output, unchanged, compared, handed);
  let again: string[] = [];
  // A first run cut tells nothing about what Python repeats, so its divergence stands.
  const reran = result.verdict === "diverged" && output?.deferred === false && ran.started;
  if (reran) {
    const second = secondRun(state, onPython, argv, (steady) =>
      compareCall(ours, theirs(output), window, ids, steady, since(window, start)),
    );
    again = second.touched;
    if (second.left?.length === 0)
      result = { verdict: "not reproducible", differences: result.differences };
  }
  const wrote = touched(state.python, pythonAfter);
  const theirsTouched = touched(state.engine, engineAfter);
  const silent = { deferred: false, exit: null, stdout: "", stderr: "" };
  if (state.chain) remember(ids, [ours, theirs({ ...silent, ...output })]);
  else resync(work.python.root, work.engine.root, [...new Set([...wrote, ...theirsTouched])]);
  resync(work.python.root, work.again.root, [...new Set([...wrote, ...again])]);
  addIds(ids, work.python.root, pythonAfter, wrote);
  state.python = pythonAfter;
  state.engine = snapshot(work.engine.root, engineAfter);
  return { command, ...result, pinned, wrote: wrote.length, reran };
}

/** Replays `calls` in order; it refuses before copying anything when bwrap cannot run. */
export function replay(calls: readonly Call[], options: ReplayOptions): Row[] {
  if (!bwrapWorks()) throw new Error(REFUSAL);
  const began = performance.now();
  const resolved = (path: string) => (existsSync(path) ? realpathSync(path) : path);
  const real = { config: resolved(options.real.config), state: resolved(options.real.state) };
  const work = workdir(real, options.scratch);
  const stub = join(work.engine.tmp, "skill", "scripts", "orch.py");
  const assets = join(options.real.config, "assets.yaml");
  const env = { AGENT_ORCHESTRATION_ASSETS: assets, ...options.env };
  try {
    if (options.native !== undefined) {
      cpSync(dirname(dirname(options.orch)), join(work.engine.tmp, "skill"), { recursive: true });
      writeFileSync(stub, "import sys\nsys.exit(97)\n");
    }
    const python = snapshot(work.python.root);
    const state: State = {
      options,
      real,
      work,
      env,
      limit: options.timeoutMs ?? 60_000,
      stub,
      ids: new Set(found(Object.values(env).join("\n"))),
      takes: new Map(),
      chain: options.chain === true,
      spent: { python: 0, engine: 0, again: 0, rest: 0 },
      python,
      engine: snapshot(work.engine.root),
      turns: 0,
      cut: 0,
    };
    addIds(state.ids, work.python.root, python, python.keys());
    const rows: Row[] = [];
    for (const call of calls) {
      rows.push(replayCall(state, call));
      const { python: p, engine: e, again: a } = state.spent;
      const rest = performance.now() - began - p - e - a;
      options.progress?.(rows.length, { ...state.spent, rest }, state.cut);
    }
    return rows;
  } finally {
    removeWorkdir(work);
  }
}
