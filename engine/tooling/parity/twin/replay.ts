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
// Both sides name the default assets file, so a ledger write `--now` alone would skip happens on
// the copies. On a chain the engine's copy is never made Python's again: Python runs on it every
// other call, where an equal answer is equal on Python's turn, and after each call the engine hands
// over; what either side showed or wrote is found (`ids.ts`), and what a call names is walked in
// each copy as its box shows it. An entry any snapshot or scan could not read, a walk that failed
// or a run cut at the cap on all it prints leaves every verdict from then on unknown, so diverged.
// Each call reports time and cut runs.
import { cpSync, existsSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { acquireVerifySlot, lowerPriorityLocally } from "../../local-priority.ts";
import { isWriteGuardOutput } from "../write-guard.ts";
import { bound, bwrapWorks, inBox, REFUSAL } from "./box.ts";
import type { Binds, Copy, Ran, Real } from "./box.ts";
import { compareCall, type Difference, type Side } from "./compare.ts";
import {
  archiveStamps,
  changedSharedArchives,
  dropAgain,
  ensureAgain,
  removeWorkdir,
  resync,
  workdir,
  type Workdir,
} from "./copies.ts";
import { ENGINE_CALL } from "./engine-call.ts";
import { addIds, found, named, notRead, remember, scanTmp } from "./ids.ts";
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
  /** Keep each copy for the whole sequence, Python on the engine's on every other call. */
  readonly chain?: boolean;
  /** Told after each call the calls done, the milliseconds so far by phase and the runs cut. */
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

/** The verdict from the engine's output, whether its copy stayed as it was, and the comparison;
 *  past a failure seen, diverged on what is `unknown` when anything is. */
export function verdictOf(
  engine: EngineOutput | undefined,
  unchanged: boolean,
  compared: (answered: EngineOutput) => readonly Difference[],
  handed?: "deferred" | "turn", // On a chain, why the output is Python's on the engine's copy.
  unknown: readonly Difference[] = [],
): { verdict: Verdict; differences: readonly Difference[] } {
  const wrote = { verdict: "deferred but wrote", differences: [] } as const;
  if (handed === "deferred" && !unchanged) return wrote;
  if (engine === undefined) return { verdict: "diverged", differences: [{ where: "exit" }] };
  if (isWriteGuardOutput(engine.stderr) || (engine.deferred && !unchanged)) return wrote;
  // An entry not read or a walk that failed may hide a difference, so no other verdict holds.
  if (unknown.length > 0) return { verdict: "diverged", differences: unknown };
  if (engine.deferred) return { verdict: "deferred without writing", differences: [] };
  const differences = compared(engine);
  const equal = { deferred: "deferred without writing", turn: "equal on Python's turn" } as const;
  const verdict = differences.length > 0 ? "diverged" : handed ? equal[handed] : "answered equal";
  return { verdict, differences };
}

const unread = (path: string): Difference => ({ where: "tree", path, what: "content" });
const UNWALKED = "(a path a call names, its walk failed)";
const UNHEARD = "(what a run printed, cut at the cap)";

interface State {
  readonly options: ReplayOptions;
  readonly real: Real;
  readonly work: Workdir;
  readonly env: Readonly<Record<string, string>>;
  readonly stub: string;
  readonly ids: Set<string>;
  /** Each copy's binds, Python's then the engine's, where the paths a call names are walked. */
  readonly views: readonly Binds[];
  readonly takes: Map<string, boolean>;
  readonly spent: Record<Phase, number>;
  /** Each side's TMPDIR as last scanned, and the entries no scan read, from the start on. */
  readonly tmps: Map<string, Tree>;
  readonly skipped: string[];
  python: Tree;
  engine: Tree;
  turns: number;
  againReady: boolean;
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

/** The tree under `root`; each entry it could not read joins those no scan reads. */
function taken(state: State, root: string, previous?: Tree): Tree {
  const tree = snapshot(root, previous);
  state.skipped.push(...notRead(tree));
  return tree;
}

/** Adds the ids `texts` name, walked from `cwd`; a walk that failed is an entry not read. */
function walk(state: State, texts: readonly string[], cwd: string): void {
  const shown = named(texts, cwd, state.views);
  if (shown === undefined) state.skipped.push(UNWALKED);
  else for (const id of found(shown)) state.ids.add(id);
}

/** The engine side's answer in its box: `engine-call.ts`'s, or the native binary's. */
function engineAnswer(state: State, run: Runner, argv: readonly string[]) {
  const [env, { native }] = [
    { ...state.env, AO_ENGINE: "ts", AO_ENGINE_RECORD: "0" },
    state.options,
  ];
  const stub = { ...env, AO_PYTHON_CLI: state.stub };
  if (native !== undefined) return nativeOutput(run(state.work.engine, [native, ...argv], stub));
  const line = [...(state.options.engine ?? [process.execPath, ENGINE_CALL]), JSON.stringify(argv)];
  return engineOutput(run(state.work.engine, line, env).stdout);
}

/** Python's run as an answer; none when its box did not see it end. */
const answerOf = ({ started, exit, stdout, stderr }: Ran): EngineOutput | undefined =>
  started ? { deferred: false, exit, stdout, stderr } : undefined;

type OnPython = (copy: Copy, argv: readonly string[]) => Ran;
type Again = (again: Side) => Difference[];

/** The engine side's run of `argv`: its answer, its copy after, whether the engine left that copy
 *  as it was, and, on a chain, why Python answered on that copy instead. */
function engineSide(state: State, run: Runner, onPython: OnPython, argv: readonly string[]) {
  const copy = state.work.engine;
  const turn = state.options.chain === true && state.turns++ % 2 === 1;
  let output = turn ? undefined : timed(state, "engine", () => engineAnswer(state, run, argv));
  let after = taken(state, copy.root, state.engine);
  const unchanged = same(state.engine, after);
  const deferred = state.options.chain === true && output?.deferred === true;
  const handed = turn ? "turn" : deferred ? "deferred" : undefined;
  if (deferred) {
    // Python on the engine's copy may undo what the engine left there, so that is scanned first.
    const short = addIds(state.ids, copy.root, after, touched(state.engine, after));
    state.skipped.push(...short, ...scanTmp(state.ids, state.tmps, copy.tmp));
  }
  if (handed !== undefined) {
    output = answerOf(timed(state, "engine", () => onPython(copy, argv)));
    after = taken(state, copy.root, after);
  }
  return { output, after, unchanged, handed } as const;
}

/** Python's second run of `argv` on the third copy: the paths it touched, and the differences left
 *  once its marks are excused; none when it was cut or never started, as it then tells nothing. */
function secondRun(state: State, onPython: OnPython, argv: readonly string[], compared: Again) {
  const rerun = timed(state, "again", () => onPython(state.work.again, argv));
  const after = taken(state, state.work.again.root);
  const steady = { root: state.work.again.root, before: state.python, after, ...rerun };
  const left = rerun.started ? compared(steady) : undefined;
  return { touched: touched(state.python, after), left };
}

/** Marks a call diverged when Python mutated a hardlinked archive file in place. */
function withArchiveDiffs(
  result: { verdict: Verdict; differences: readonly Difference[] },
  mutated: readonly string[],
) {
  if (mutated.length === 0) return result;
  const archiveDiffs: Difference[] = mutated.map((path) => ({
    where: "tree",
    path,
    what: "content",
  }));
  return { verdict: "diverged" as const, differences: [...result.differences, ...archiveDiffs] };
}

/** Materializes `work.again` before a call runs in normal mode so both sides mutating never
 *  requires re-reading live `state.real`. */
function ensurePreCallAgain(state: State): void {
  if (state.againReady || state.options.chain === true) return;
  ensureAgain(state.work, state.work.python.root);
  state.tmps.set(state.work.again.tmp, taken(state, state.work.again.tmp));
  state.againReady = true;
}

/** Releases the speculative `work.again` copy when a read-only call did not diverge. */
function releaseIdleAgain(state: State, reran: boolean, pythonUnchanged: boolean): void {
  if (reran || !pythonUnchanged || state.options.chain === true || !state.againReady) return;
  dropAgain(state.work);
  state.tmps.delete(state.work.again.tmp);
  state.againReady = false;
}

/** Ensures `work.again` holds pre-call state for Python's second run on the first divergence. */
function readyAgain(
  state: State,
  pythonUnchanged: boolean,
  engineUnchanged: boolean,
  archiveMutated: boolean,
): boolean {
  if (archiveMutated) return false;
  if (state.againReady) return true;
  const { options, work } = state;
  if (pythonUnchanged) ensureAgain(work, work.python.root);
  else if (engineUnchanged && options.chain !== true) ensureAgain(work, work.engine.root);
  else return false;
  state.tmps.set(work.again.tmp, taken(state, work.again.tmp));
  state.againReady = true;
  return true;
}

/** Resyncs copies and updates tracked ids/snapshots after a call finishes. */
function syncAfterCall(
  state: State,
  heard: readonly string[],
  at: { root: string; before: Tree; after: Tree },
  pythonAfter: Tree,
  wrote: string[],
  theirsTouched: readonly string[],
  again: readonly string[],
  pythonUnchanged: boolean,
  hasMore: boolean,
): void {
  const { options, work, ids } = state;
  const said = { deferred: false, exit: null, stdout: heard.join("\n"), stderr: "" };
  if (options.chain === true) state.skipped.push(...remember(ids, [{ ...at, ...said, exit: -1 }]));
  else resync(work.python.root, work.engine.root, [...new Set([...wrote, ...theirsTouched])]);
  if (state.againReady)
    resync(work.python.root, work.again.root, [...new Set([...wrote, ...again])]);
  state.skipped.push(...addIds(ids, work.python.root, pythonAfter, wrote));
  const tmps = state.againReady
    ? [work.python, work.engine, work.again]
    : [work.python, work.engine];
  for (const { tmp } of tmps) state.skipped.push(...scanTmp(ids, state.tmps, tmp));
  if (hasMore && !state.againReady && !pythonUnchanged) {
    ensureAgain(work, work.python.root);
    state.tmps.set(work.again.tmp, taken(state, work.again.tmp));
    state.againReady = true;
  }
}

/** One call's row; it leaves the copies ready for the next call. */
function replayCall(state: State, { argv: words, cwd }: Call, hasMore: boolean): Row {
  const { options, work, ids } = state;
  const command = words[0] ?? "";
  const gone = { verdict: "no working folder", pinned: false, wrote: 0, reran: false } as const;
  if (!existsSync(cwd)) return { command, ...gone, differences: [] };
  // What every run of the call printed, Python's too, even one cut or with no answer.
  const heard: string[] = [];
  const run: Runner = (copy, line, env = state.env) => {
    const call = { cwd, env: { ...env, AO_NO_DAEMON: "1" }, command: line, words };
    const ran = inBox(copy, state.real, call, options.timeoutMs ?? 60_000);
    heard.push(ran.stdout, ran.stderr);
    if (ran.overflowed) state.skipped.push(UNHEARD);
    if (!ran.started && ran.exit === -1) state.cut++;
    return ran;
  };
  // Every Python run is told it was handed off, so orch.py never hands a call to the engine.
  const onPython: OnPython = (copy, argv) =>
    run(copy, ["python3", "-I", options.orch, ...argv], { ...state.env, _AO_HANDED_OFF: "1" });
  // argparse refuses the probe before the command runs, so it writes nothing.
  const probe = () => acceptsNow(onPython(work.python, [command, "--now"]).stderr);
  const pinned = state.takes.get(command) ?? probe();
  state.takes.set(command, pinned);
  const argv = pinNow(words, pinned, options.now);
  walk(state, [cwd, ...argv], cwd);
  ensurePreCallAgain(state);
  const beforeArchives = archiveStamps(work);
  const start = Date.now();
  const ran = timed(state, "python", () => onPython(work.python, argv));
  // A box that never started Python (its folder is not in the box) leaves nothing to compare.
  if (!ran.started && ran.exit !== -1) return { command, ...gone, differences: [] };
  const pythonAfter = taken(state, work.python.root, state.python);
  const { output, after: engineAfter, unchanged, handed } = engineSide(state, run, onPython, argv);
  const mutatedArchives = changedSharedArchives(
    beforeArchives,
    archiveStamps(work),
    work.sharedArchives,
  );
  const wrote = touched(state.python, pythonAfter);
  const theirsTouched = touched(state.engine, engineAfter);
  // An entry not read may hold an id this or a later call shows: none of them is compared.
  for (const { tmp } of [work.python, work.engine]) taken(state, tmp, state.tmps.get(tmp));
  const blind = [...new Set(state.skipped)].map(unread);
  const window = pinned ? null : { start, end: Date.now() };
  const ours = { root: work.python.root, before: state.python, after: pythonAfter, ...ran };
  const at = { root: work.engine.root, before: state.engine, after: engineAfter };
  const theirs = (out: EngineOutput): Side => ({ ...at, ...out, exit: out.exit ?? -1 });
  const compared = (answered: EngineOutput) => compareCall(ours, theirs(answered), window, ids);
  let result = withArchiveDiffs(
    verdictOf(output, unchanged, compared, handed, blind),
    mutatedArchives,
  );
  let again: string[] = [];
  const pythonUnchanged = same(state.python, pythonAfter);
  // A first run cut tells nothing about what Python repeats, so its divergence stands; nor does a
  // run nothing is compared with or one that mutated a shared archive inode in place.
  const answered = output?.deferred === false && ran.started && blind.length === 0;
  const reran =
    answered &&
    result.verdict === "diverged" &&
    readyAgain(state, pythonUnchanged, unchanged, mutatedArchives.length > 0);
  if (reran) {
    const second = secondRun(state, onPython, argv, (steady) =>
      compareCall(ours, theirs(output), window, ids, steady, window && { start, end: Date.now() }),
    );
    again = second.touched;
    if (second.left?.length === 0)
      result = { verdict: "not reproducible", differences: result.differences };
  }
  releaseIdleAgain(state, reran, pythonUnchanged);
  syncAfterCall(
    state,
    heard,
    at,
    pythonAfter,
    wrote,
    theirsTouched,
    again,
    pythonUnchanged,
    hasMore,
  );
  state.python = pythonAfter;
  state.engine = taken(state, work.engine.root, engineAfter);
  return { command, ...result, pinned, wrote: wrote.length, reran };
}

/** Replays `calls` in order; it refuses before copying anything when bwrap cannot run. */
export function replay(calls: readonly Call[], options: ReplayOptions): Row[] {
  lowerPriorityLocally();
  if (!bwrapWorks()) throw new Error(REFUSAL);
  const slot = acquireVerifySlot("replay");
  let work: Workdir | undefined;
  try {
    const began = performance.now();
    const resolved = (path: string) => (existsSync(path) ? realpathSync(path) : path);
    const real = { config: resolved(options.real.config), state: resolved(options.real.state) };
    work = workdir(real, options.scratch);
    const stub = join(work.engine.tmp, "skill", "scripts", "orch.py");
    const assets = join(options.real.config, "assets.yaml");
    const env = { AGENT_ORCHESTRATION_ASSETS: assets, ...options.env };
    if (options.native !== undefined) {
      cpSync(dirname(dirname(options.orch)), join(work.engine.tmp, "skill"), { recursive: true });
      writeFileSync(stub, "import sys\nsys.exit(97)\n");
    }
    const given = [...Object.values(env), options.real.config, options.real.state, work.root];
    const againReady = options.chain === true;
    if (againReady) ensureAgain(work);
    const state: State = {
      options,
      real,
      work,
      env,
      stub,
      ids: new Set(),
      views: [work.python, work.engine].map((copy) => bound(copy, real)),
      takes: new Map(),
      spent: { python: 0, engine: 0, again: 0, rest: 0 },
      tmps: new Map(),
      skipped: [],
      python: new Map(),
      engine: new Map(),
      turns: 0,
      againReady,
      cut: 0,
    };
    [state.python, state.engine] = [taken(state, work.python.root), taken(state, work.engine.root)];
    // Each TMPDIR as it starts: the native engine's holds a copy of the skill folder.
    const initTmps = againReady
      ? [work.python, work.engine, work.again]
      : [work.python, work.engine];
    for (const { tmp } of initTmps) state.tmps.set(tmp, taken(state, tmp));
    walk(state, given, "/");
    for (const [root, tree] of [[work.python.root, state.python], ...state.tmps] as const)
      state.skipped.push(...addIds(state.ids, root, tree, [...tree.keys()]));
    const rows: Row[] = [];
    for (const [index, call] of calls.entries()) {
      rows.push(replayCall(state, call, index + 1 < calls.length));
      const { python: p, engine: e, again: a } = state.spent;
      const rest = performance.now() - began - p - e - a;
      options.progress?.(rows.length, { ...state.spent, rest }, state.cut);
    }
    return rows;
  } finally {
    try {
      if (work !== undefined) removeWorkdir(work);
    } finally {
      slot.release();
    }
  }
}
