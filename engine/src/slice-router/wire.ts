/**
 * The CLI end of the slice router: runs a Slice A or Slice C command in TypeScript when the
 * settings opt in, and returns `undefined` (run the Python bridge) in every other case. The default
 * engine is `python`, so a host without `preferences.runtime.engine` or `AO_ENGINE` changes nothing:
 * nothing past the assets file is read, no handler module is loaded and nothing is written. A
 * followed command (`review-round` on Node, #617) stays Python's: its hook runs Python itself and
 * then completes what TypeScript adds after it, or returns `undefined` so `main` runs Python alone.
 * Under `hybrid`, a sampled call of a write-free form is answered by Python and compared (`shadow.ts`);
 * an uncompared call gets the engine's answer only for a proven form (`stages.ts`).
 */
import { closeSync, constants, fstatSync, openSync, readSync, statSync, writeSync } from "node:fs";
import process from "node:process";

import {
  ASSETS_ENV,
  assetsPath,
  loadAssets,
  type ReadBytes,
  type YamlValue,
} from "../core/entry.ts";
import { captureDispatch, lossy, lossyEnvironment, type Captured } from "../dispatcher.ts";
import { deferHealthNote, failureNote, discoveryOutput } from "./failure-note.ts";
import { recordCall, recordStateExists, type Outcome } from "./record.ts";
import {
  NODE_SLICES,
  PORTED_COMMANDS,
  runtimeSettings,
  type Env,
  type RouteContext,
  type RuntimeSettings,
} from "./router.ts";
import { compare, countRun, due, type Comparison } from "./shadow.ts";
import { approved, PROVEN } from "./stages.ts";
import { resetWrite, writeGuard } from "./wrote.ts";

/** What the running executable is: the native binary has no Node, the Node source has no native. */
interface Hosting {
  native: boolean;
  node: boolean;
}

/** A dispatcher result, the shape Slice A and Slice C share. */
type Dispatched =
  | { status: "handled"; exitCode: number; stdout: string; stderr: string }
  | { status: "defer"; reason: string };
export type Dispatch = (
  command: string,
  argv: readonly string[],
  ctx: { route: RouteContext; cwd: string },
) => Dispatched;
/** A followed command's hook: Python's exit code once it ran, or `undefined` before it runs. */
export type Follow = (
  argv: readonly string[],
  ctx: { env: Env; cwd: string; read: ReadBytes; stderr: (text: string) => void },
  py?: readonly string[],
) => Promise<number | undefined>;
type BridgeHook = (
  argv: readonly string[],
  ctx: Pick<WireOptions, "stdout" | "stderr"> & { env: Env; cwd: string; read: ReadBytes },
) =>
  | { status: "exit"; code: number }
  | { status: "run"; argv: string[]; pythonPrefix?: readonly string[] | undefined };

export interface WireOptions extends Hosting {
  /** Loads the handlers once the settings opt in; the default engine never calls it. */
  load: () => Promise<Dispatch>;
  /** Commands Python runs and a hook follows, once the settings opt in. */
  follow?: ReadonlyMap<string, Follow>;
  env?: Env;
  cwd?: string;
  /** Reads the assets file: bytes, `undefined` when it does not exist, a throw when unreadable. */
  read?: ReadBytes;
  stdout?: ((text: string) => void) | undefined;
  stderr?: ((text: string) => void) | undefined;
  /** Runs Python for a comparison; defaults to the bridge. */
  python?: (argv: readonly string[]) => Captured | undefined;
  /** Picks the sampled calls; defaults to `Math.random`. */
  random?: () => number;
  /** For tests of the engine's own answer; defaults to the constant list in `stages.ts`. */
  proven?: ReadonlySet<string>;
  /** Release exclusions: commands whose native build has a compiler gap. Defaults to `NODE_SLICES`. */
  nodeSlices?: readonly string[];
  beforeRun?: BridgeHook;
  selectCapture?: RouteContext["selectCapture"];
}

const ported = new Set<string>(PORTED_COMMANDS);

function readFile(path: string): Uint8Array | undefined {
  let fd = -1;
  try {
    // Only a regular file is read here: a pipe or device (`/dev/stdin`, a FIFO) is the bridge's to
    // consume. The descriptor is checked again after a non-blocking open, in case the path changed.
    // The path is checked first and never opened when it is not a regular file: opening a FIFO, even
    // without blocking, would release a waiting writer before the bridge could read it.
    if (!statSync(path).isFile()) throw new Error("the assets path is not a regular file");
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error("the assets path is not a regular file");
    const bytes = Buffer.alloc(info.size);
    let size = 0;
    for (let got = 1; got > 0 && size < bytes.length; size += got)
      got = readSync(fd, bytes, size, bytes.length - size, size);
    return bytes.subarray(0, size);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  } finally {
    if (fd !== -1) closeSync(fd);
  }
}

/** The assets as plain objects, or `undefined` when they cannot be parsed at all (the bridge decides). */
function tryLoad(path: string, read: ReadBytes): { assets: unknown } | undefined {
  try {
    const loaded = loadAssets(path, read);
    return loaded.ok ? { assets: plain(loaded.assets) } : undefined;
  } catch {
    return undefined;
  }
}

/** The router reads plain objects; YAML mappings are Maps (own keys such as `__proto__` survive). */
function plain(value: YamlValue): unknown {
  if (value instanceof Map) {
    const entries: [string, unknown][] = [];
    for (const [key, item] of value) entries.push([key, plain(item)]);
    return Object.fromEntries(entries);
  }
  return Array.isArray(value) ? value.map(plain) : value;
}

function write(
  sink: ((text: string) => void) | undefined,
  stream: NodeJS.WriteStream,
  data: string | Buffer,
) {
  if (typeof data === "string" ? data === "" : data.length === 0) return;
  if (sink === undefined) stream.write(data);
  else sink(typeof data === "string" ? data : data.toString("utf8"));
}

/**
 * Writes `data` to stdout at once; `false` when it cannot be written (a closed pipe, a full disk).
 * A stream would raise that error later, as an uncaught one.
 */
function delivered(data: Buffer): boolean {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let at = 0; at < data.length;) {
    try {
      at += writeSync(1, data, at);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EAGAIN")) return false;
      // A full non-blocking pipe: wait for the reader.
      Atomics.wait(pause, 0, 0, 5);
    }
  }
  return true;
}

/**
 * A followed command's note on stderr, written at once. A stream would raise its write error (EPIPE
 * on a pipe its reader closed) later, after Python's exit code was returned, and replace it; here it
 * throws in the hook, which keeps Python's exit code.
 */
function note(text: string): void {
  const bytes = Buffer.from(text);
  for (let at = 0; at < bytes.length;) at += writeSync(2, bytes, at);
}

/** The assets and engine when the settings opt in to the TypeScript engine; else the bridge. */
function optedIn(
  argv: readonly string[],
  env: Env,
  read: ReadBytes,
): { assets: unknown; engine: RuntimeSettings["engine"]; released: boolean } | undefined {
  if (argv.some(lossy) || lossyEnvironment()) return undefined; // the bridge refuses with its message
  const home = env.HOME ?? "";
  if (home === "" && (env[ASSETS_ENV] ?? "") === "") return undefined;
  const loaded = tryLoad(assetsPath(env, home), read);
  if (loaded === undefined) return undefined;
  const settings = runtimeSettings(loaded.assets, env);
  if (settings.error !== null || settings.engine === "python") return undefined;
  const released =
    env._AO_RELEASED === "1" &&
    runtimeSettings(loaded.assets, { ...env, _AO_RELEASED: undefined }).engine === "python";
  return { assets: loaded.assets, engine: settings.engine, released };
}

/** What one call knows once routed: whether the engine answers it and whether it is compared. */
interface Call {
  route: RouteContext;
  env: Env;
  cwd: string;
  answers: boolean;
  shadow: boolean;
  /** Why the call is Python's when the engine may not answer it. */
  held: string;
  record: (outcome: Outcome) => void;
  py?: readonly string[] | undefined;
}

/** Runs the handler; `undefined` when a form that is only compared failed to load or run. */
async function timed(
  options: WireOptions,
  [command = "", ...argv]: readonly string[],
  { route, cwd, answers }: Call,
): Promise<{ result: Dispatched; ms: number } | undefined> {
  try {
    const dispatch = await options.load();
    const before = Date.now();
    const result = dispatch(command, argv, { route, cwd });
    return { result, ms: Date.now() - before };
  } catch (error) {
    // A form the engine only compares must not fail with it.
    if (answers) throw error;
    return undefined;
  }
}

/** The comparison with the real bridge and streams; `undefined` when Python could not be run. */
function shadowCall(
  argv: readonly string[],
  options: WireOptions,
  run: Pick<Comparison, "env" | "cwd" | "engine">,
  prefix?: readonly string[],
) {
  const pyArgv = prefix !== undefined ? [...prefix, ...argv] : argv;
  const bridge = options.python ?? ((all) => captureDispatch(all, options.native));
  return compare({
    ...run,
    argv,
    python: () => bridge(pyArgv),
    // Python's piped stderr is written as it goes, its stdout at exit.
    print: (stdout, stderr) => {
      write(options.stderr, process.stderr, stderr);
      if (options.stdout !== undefined) write(options.stdout, process.stdout, stdout);
      if (options.stdout !== undefined || delivered(stdout)) return undefined;
      // Python, with the same stdout, fails as it would alone.
      const again = captureDispatch(pyArgv, options.native, "inherit");
      if (again === undefined) return undefined;
      write(options.stderr, process.stderr, again.stderr.subarray(stderr.length));
      return again.code;
    },
  });
}

function stopAfterWrite(
  options: WireOptions,
  record: (outcome: Outcome) => void,
  message: string,
): number {
  write(options.stderr, process.stderr, message);
  record({ exit: 1 });
  return 1;
}

function noteFailure(options: WireOptions, env: Env, command: string): void {
  const message = failureNote(env, command);
  if (message === undefined) return;
  try {
    if (options.stderr === undefined) note(message);
    else write(options.stderr, process.stderr, message);
  } catch {
    return;
  }
}

/** Printed after the answer, so a shadow comparison never sees it. */
function healthAdvice(options: WireOptions, env: Env, command: string): void {
  if (command !== "check" && command !== "board") return;
  const advice = deferHealthNote(env);
  if (advice !== "") write(options.stderr, process.stderr, advice);
}

/** Runs a ported command and prints the engine's answer, or Python's when it is compared. */
async function answer(
  argv: readonly string[],
  options: WireOptions,
  call: Call,
): Promise<number | undefined> {
  const { env, cwd, answers, held, record } = call;
  const command = argv[0] ?? "";
  resetWrite();
  try {
    let run: { result: Dispatched; ms: number } | undefined;
    try {
      run = await timed(options, argv, call);
    } catch (error) {
      const blocked = writeGuard(argv);
      if (blocked !== undefined) return stopAfterWrite(options, record, blocked);
      throw error;
    }
    const blocked = writeGuard(argv);
    if (run === undefined) {
      if (blocked !== undefined) return stopAfterWrite(options, record, blocked);
      noteFailure(options, env, command);
      record({ defer: "handler failed:" });
      return undefined;
    }
    const { result, ms } = run;
    if (result.status === "defer") {
      if (blocked !== undefined) return stopAfterWrite(options, record, blocked);
      if (result.reason.startsWith("handler failed:")) noteFailure(options, env, command);
      if (call.shadow) countRun(env, command, ms, 0);
      record({ defer: result.reason });
      return undefined;
    }
    if (call.shadow) {
      if (blocked !== undefined) return stopAfterWrite(options, record, blocked);
      const done = shadowCall(argv, options, { env, cwd, engine: { ...result, ms } }, call.py);
      if (done !== undefined) {
        healthAdvice(options, env, command);
        record({ exit: done.exit, ms, shadow: done.verdict });
        return done.exit;
      }
      if (!answers) {
        record({ defer: held });
        return undefined;
      }
    }
    write(options.stdout, process.stdout, result.stdout);
    write(
      options.stderr,
      process.stderr,
      discoveryOutput(argv, env, cwd, result.exitCode, result.stderr),
    );
    healthAdvice(options, env, command);
    record({ exit: result.exitCode });
    return result.exitCode;
  } finally {
    resetWrite();
  }
}

/**
 * Whether the engine may answer this call, whether it is compared, and how it is recorded. Only
 * `hybrid` records, and there only proven forms of an approved stage are answered.
 */
function gate(
  argv: readonly string[],
  options: WireOptions,
  at: {
    env: Env;
    cwd: string;
    hybrid: boolean;
    released: boolean;
    followed: boolean;
    started: number;
  },
): Pick<Call, "answers" | "shadow" | "held" | "record"> {
  const { env, cwd, hybrid } = at;
  const stage = approved(argv);
  const proven = options.proven ?? PROVEN;
  const answers = !hybrid || (stage && proven.has(argv[0] ?? ""));
  const explicitHybrid = hybrid && !at.released;
  const turn =
    explicitHybrid && !at.followed
      ? due(env, argv, cwd, options.random ?? Math.random, proven)
      : undefined;
  const shadow = turn === "compare";
  const record = (outcome: Outcome) => {
    if (!hybrid) return;
    if (at.released && !recordStateExists(env)) return;
    const noted = turn === undefined || shadow ? outcome : { ...outcome, shadow: turn };
    recordCall(env, argv, at.started, noted);
  };
  return { answers, shadow, held: stage ? "form not proven" : "stage not approved", record };
}

function bridgeCall(
  argv: readonly string[],
  command: string,
  shadow: boolean,
  options: WireOptions,
  ctx: { env: Env; cwd: string; read: ReadBytes },
): ReturnType<BridgeHook> {
  if (options.beforeRun === undefined || command === "check" || (command === "select" && !shadow))
    return { status: "run", argv: [...argv], pythonPrefix: undefined };
  return options.beforeRun(argv, { ...ctx, stdout: options.stdout, stderr: options.stderr });
}

/**
 * The exit code of a command the TypeScript engine handled (its output is already written), or
 * `undefined` when the Python bridge must run it.
 */
export async function runPorted(
  argv: readonly string[],
  options: WireOptions,
): Promise<number | undefined> {
  const command = argv[0];
  const started = Date.now();
  const env = options.env ?? process.env;
  const follow = command === undefined ? undefined : options.follow?.get(command);
  if (command === undefined || (!ported.has(command) && follow === undefined)) return undefined;
  const read = options.read ?? readFile;
  const loaded = optedIn(argv, env, read);
  if (loaded === undefined) return undefined;
  const hybrid = loaded.engine === "hybrid";
  const cwd = options.cwd ?? process.cwd();
  const followed = follow !== undefined;
  const call = gate(argv, options, {
    env,
    cwd,
    hybrid,
    released: loaded.released,
    followed,
    started,
  });
  const { answers, shadow, held, record } = call;
  if (!answers && !shadow) {
    record({ defer: held });
    return undefined;
  }
  const bridged = bridgeCall(argv, command, shadow, options, { env, cwd, read });
  if (bridged.status === "exit") return bridged.code;
  const { argv: runArgv, pythonPrefix: py } = bridged;
  if (ported.has(command)) {
    const route: RouteContext = {
      assets: loaded.assets,
      env,
      ...(options.selectCapture === undefined ? {} : { selectCapture: options.selectCapture }),
      nativeAvailable: options.native,
      nodeAvailable: options.node,
      nodeSlices: options.nodeSlices ?? NODE_SLICES,
    };
    const handled = await answer(runArgv, options, { route, env, cwd, py, ...call });
    if (handled !== undefined) return handled;
  }
  return follow?.(runArgv.slice(1), { env, cwd, read, stderr: options.stderr ?? note }, py);
}
