// The CLI router loads TypeScript handlers only when the settings opt in. Python is the default.
// Hybrid samples write-free forms for comparison and uses the engine answer for proven forms.
import { writeSync } from "node:fs";

import { captureDispatch, type Captured } from "../dispatcher.ts";
import { deferHealthNote, failureNote, discoveryOutput, deferredRefusal } from "./failure-note.ts";
import {
  LockMeter,
  noteHandlerError,
  recordCall,
  recordStateExists,
  resetHandlerError,
  takeHandlerError,
  type Outcome,
} from "./record.ts";
import {
  PORTED_COMMANDS,
  pythonRefusal,
  WORKTREES_OVERRIDE,
  routeCommand,
  type Env,
  type RouteContext,
  type RuntimeOptions,
} from "./router.ts";
import { compare, countRun, due, type Comparison } from "./shadow.ts";
import { approved, PROVEN } from "./stages.ts";
import {
  encodingProblem,
  helpWithoutPython,
  knownAssetsPath,
  optedIn,
  prefixedSelectHold,
  probeArgvBeforeConfig,
  probeDiagnosticsNeedPython,
  readFile,
  routeContext,
  usageBeforeConfig,
  wireAssets,
  type ReadBytes,
} from "./wire-assets.ts";
import { allowsPrefix, hasRoutableCommand, invocation, rootAnswer } from "./wire-root.ts";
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
  ctx: { route: RouteContext; cwd: string; assetsPath?: string },
  globalHarness?: string,
) => Dispatched;
/** A followed command's hook: Python's exit code once it ran, or `undefined` before it runs. */
export type Follow = (
  argv: readonly string[],
  ctx: { env: Env; cwd: string; read: ReadBytes; stderr: (text: string) => void },
  py?: readonly string[],
) => Promise<number | undefined>;
type BridgeArgvResult = ReturnType<typeof import("./bridge-discovery.ts").applyDiscoveryBridge>;
type BridgeHook = (
  argv: readonly string[],
  ctx: Pick<WireOptions, "stdout" | "stderr"> & { env: Env; cwd: string; read: ReadBytes },
) => BridgeArgvResult;

/** Evaluates the #3391 short-ref hold for a prefixed `select` call without pulling Slice A into `wire.ts`. */
export type PrefixedSelect = (call: {
  original: readonly string[];
  prefix: readonly string[];
  argv: readonly string[];
  ctx: { route: RouteContext; cwd: string; assetsPath?: string };
  env: Env;
  read?: ReadBytes | undefined;
  allowPython: boolean;
}) => Promise<Dispatched | undefined> | Dispatched | undefined;

export interface WireOptions extends Hosting, RuntimeOptions {
  /** Loads the handlers when TypeScript can answer; `argv` follows the command. */
  load: (command?: string, argv?: readonly string[]) => Promise<Dispatch>;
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
  prefixedSelect?: PrefixedSelect;
  selectCapture?: RouteContext["selectCapture"];
}

const ported = new Set<string>(PORTED_COMMANDS);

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

/** What one call knows once routed: whether the engine answers it and whether it is compared. */
interface Call {
  route: RouteContext;
  env: Env;
  cwd: string;
  assetsPath?: string;
  globalHarness?: string | undefined;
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
  { route, cwd, assetsPath, globalHarness, answers }: Call,
): Promise<{ result: Dispatched; ms: number } | undefined> {
  try {
    const dispatch = await options.load(command, argv);
    const before = Date.now();
    resetHandlerError();
    const context = assetsPath === undefined ? { route, cwd } : { route, cwd, assetsPath };
    const result = dispatch(command, argv, context, globalHarness);
    return { result, ms: Date.now() - before };
  } catch (error) {
    // A form the engine only compares must not fail with it.
    if (answers) throw error;
    noteHandlerError(error);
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
  const compared = compare({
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
  if (compared === undefined) return undefined;
  return { exit: compared.exit, verdict: compared.verdict ?? "failed" } as const;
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

function refuse(options: WireOptions, reason: string): number {
  write(options.stderr, process.stderr, `error: ${reason}\n`);
  return 1;
}

function refuseDeferred(
  options: WireOptions,
  [command = "", ...argv]: readonly string[],
  reason: string,
): number {
  const { code, text } = deferredRefusal(command, argv, reason);
  write(options.stderr, process.stderr, text);
  return code;
}

function emitNote(options: WireOptions, text: string): void {
  if (text === "") return;
  try {
    if (options.stderr === undefined) note(text);
    else write(options.stderr, process.stderr, text);
  } catch {
    return;
  }
}

function noteFailure(options: WireOptions, env: Env, command: string): void {
  const message = failureNote(env, command);
  if (message === undefined) return;
  emitNote(options, message);
}

/** Printed after the answer, so a shadow comparison never sees it. */
function healthAdvice(options: WireOptions, env: Env, command: string): void {
  if (command !== "check" && command !== "board") return;
  emitNote(options, deferHealthNote(env));
}

function finishCheck(
  argv: readonly string[],
  options: WireOptions,
  env: Env,
  cwd: string,
  exitCode: number,
): void {
  if (argv[0] === "check" && exitCode === 0)
    emitNote(options, discoveryOutput(argv, env, cwd, 0, ""));
}

function writeAnswer(
  argv: readonly string[],
  options: WireOptions,
  env: Env,
  cwd: string,
  result: Extract<Dispatched, { status: "handled" }>,
): void {
  write(options.stdout, process.stdout, result.stdout);
  if (argv[0] === "check") {
    write(options.stderr, process.stderr, result.stderr);
    finishCheck(argv, options, env, cwd, result.exitCode);
  } else {
    write(
      options.stderr,
      process.stderr,
      discoveryOutput(argv, env, cwd, result.exitCode, result.stderr),
    );
  }
}

const canCompare = (call: Call): boolean =>
  call.shadow && call.route.landingLock?.timedOut !== true;

function retryArgs(call: Call, argv: readonly string[]): readonly string[] {
  const original = call.route.probeBridge?.original;
  return original === undefined ? argv : invocation(original, call.env).argv;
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
      if (options.allowPython === false) return refuse(options, String(error));
      throw error;
    }
    const blocked = writeGuard(argv);
    if (run === undefined) {
      const info = takeHandlerError();
      if (blocked !== undefined) return stopAfterWrite(options, record, blocked);
      noteFailure(options, env, command);
      record({
        defer: "handler failed:",
        ...(info === undefined ? {} : { errClass: info.errClass, errCode: info.errCode }),
      });
      return undefined;
    }
    const { result, ms } = run;
    if (result.status === "defer") {
      const handlerFailed = result.reason.startsWith("handler failed:");
      const info = handlerFailed ? takeHandlerError() : undefined;
      if (blocked !== undefined) return stopAfterWrite(options, record, blocked);
      if (options.allowPython === false)
        return refuseDeferred(options, retryArgs(call, argv), result.reason);
      if (handlerFailed) noteFailure(options, env, command);
      if (call.shadow) countRun(env, command, ms, 0);
      record({
        defer: result.reason,
        ...(info === undefined ? {} : { errClass: info.errClass, errCode: info.errCode }),
      });
      return undefined;
    }
    if (canCompare(call)) {
      if (blocked !== undefined) return stopAfterWrite(options, record, blocked);
      const done = shadowCall(argv, options, { env, cwd, engine: { ...result, ms } }, call.py);
      if (done !== undefined) {
        finishCheck(argv, options, env, cwd, done.exit);
        healthAdvice(options, env, command);
        record({ exit: done.exit, ms, shadow: done.verdict });
        return done.exit;
      }
      if (!answers) {
        record({ defer: held });
        return undefined;
      }
    }
    writeAnswer(argv, options, env, cwd, result);
    if (options.allowPython !== false) healthAdvice(options, env, command);
    record({ exit: result.exitCode });
    return result.exitCode;
  } finally {
    resetHandlerError();
    resetWrite();
  }
}

/** The answer, comparison, and recording policy for one call. */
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
    meter: LockMeter;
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
    if (options.selectCapture?.argvRejected === true || (at.released && !recordStateExists(env)))
      return;
    const noted = turn === undefined || shadow ? outcome : { ...outcome, shadow: turn };
    recordCall(env, argv, at.started, noted, at.meter);
  };
  return { answers, shadow, held: stage ? "form not proven" : "stage not approved", record };
}

function bridgeCall(
  original: readonly string[],
  argv: readonly string[],
  command: string,
  shadow: boolean,
  options: WireOptions,
  ctx: { env: Env; cwd: string; read: ReadBytes },
): ReturnType<BridgeHook> {
  const offset = original.length - argv.length;
  // The prefixed selection queries need no discovery. Replay the original prefix for shadow.
  if (offset > 0 && (command !== "probe" || options.beforeRun === undefined))
    return { status: "run", argv: [...argv], pythonPrefix: original.slice(0, offset) };
  if (options.beforeRun === undefined || command === "check" || (command === "select" && !shadow))
    return { status: "run", argv: [...original], pythonPrefix: undefined };
  const bridged = options.beforeRun(original, {
    ...ctx,
    stdout: options.stdout,
    stderr: options.stderr,
  });
  if (offset === 0 || bridged.status !== "run") return bridged;
  return {
    ...bridged,
    argv: bridged.argv.slice(offset),
    pythonPrefix: [...(bridged.pythonPrefix ?? []), ...original.slice(0, offset)],
  };
}

/** Routing drops the router's warnings; the one a removed command leaves is worth showing. */
function warnStaleOverride(warnings: readonly string[], options: WireOptions): void {
  if (warnings.includes(WORKTREES_OVERRIDE))
    write(options.stderr, process.stderr, `warning: ${WORKTREES_OVERRIDE}\n`);
}

function writeUsage(
  options: WireOptions,
  { stdout, stderr, exitCode }: Extract<Dispatched, { status: "handled" }>,
): number {
  write(options.stdout, process.stdout, stdout);
  write(options.stderr, process.stderr, stderr);
  return exitCode;
}

async function runPrefixedSelectHold(
  original: readonly string[],
  env: Env,
  options: WireOptions,
  base: Env,
): Promise<number | undefined> {
  const result = await prefixedSelectHold(original, env, options, base);
  if (result === undefined) return undefined;
  if (result.status === "error") return refuse(options, result.message);
  if (result.status === "defer")
    return options.allowPython === false
      ? refuseDeferred(options, result.argv, result.reason)
      : undefined;
  return writeUsage(options, result);
}

async function withoutPython(
  original: readonly string[],
  parsed: ReturnType<typeof invocation>,
  options: WireOptions,
  base: Env,
): Promise<number> {
  const { argv, env, cmd, subArgv } = parsed;
  const cwd = options.cwd ?? process.cwd();
  const encoding = encodingProblem(original, env);
  if (encoding !== undefined) return refuse(options, encoding);
  if (env.AO_ENGINE === "python") return refuse(options, pythonRefusal(options));
  const admitted = allowsPrefix(parsed);
  const help = helpWithoutPython(admitted ? argv : original);
  if (help !== undefined) {
    write(options.stdout, process.stdout, help);
    return 0;
  }
  const path = knownAssetsPath(env);
  const read = options.read ?? readFile;
  const pre =
    rootAnswer(parsed) ?? usageBeforeConfig(cmd ?? "", subArgv, env, cwd, path ?? "", read);
  if (pre?.status === "handled") return writeUsage(options, pre);
  return (
    (await runPrefixedSelectHold(original, env, options, base)) ??
    (admitted
      ? runWithoutPython(original, parsed, options, cwd, path, read)
      : refuseDeferred(options, argv, "--harness"))
  );
}

async function runWithoutPython(
  original: readonly string[],
  { argv, env, cmd, globalHarness }: ReturnType<typeof invocation>,
  options: WireOptions,
  cwd: string,
  path: string | undefined,
  read: ReadBytes,
): Promise<number> {
  const loaded = wireAssets(path, read);
  if ("error" in loaded) return refuse(options, loaded.error);
  const probe = cmd === "probe" ? { original, snapshot: undefined } : undefined;
  const route = routeContext(loaded.assets, env, options, probe);
  const chosen = routeCommand(cmd ?? "", route);
  warnStaleOverride(chosen.warnings, options);
  if (chosen.runtime === "unavailable") return refuse(options, chosen.reason);
  const result = await answer(argv, options, {
    route,
    env,
    cwd,
    globalHarness,
    answers: true,
    shadow: false,
    held: "",
    record: () => {},
    // Existing handlers can read this path as absent because its parent is an executable file.
    ...(path === undefined ? { assetsPath: `${process.execPath}/assets.yaml` } : {}),
  });
  return result ?? refuse(options, "TypeScript did not answer the command");
}

function earlyProbe(
  original: readonly string[],
  { cmd, subArgv, argv, env }: ReturnType<typeof invocation>,
  options: WireOptions,
): { code: number | undefined } | undefined {
  if (cmd !== "probe" || (original[0] !== cmd && encodingProblem(original, env) !== undefined))
    return undefined;
  const probe = probeArgvBeforeConfig(cmd, subArgv, env);
  if (probe === undefined || probe.status === "parsed") return undefined;
  if (
    probe.status === "handled" &&
    (probe.exitCode === 0 || original[0] === "probe") &&
    !probeDiagnosticsNeedPython(env)
  )
    return { code: writeUsage(options, probe) };
  const reason =
    probe.status === "defer" ? probe.reason : "probe diagnostics may use argparse colours";
  return {
    code: options.allowPython === false ? refuseDeferred(options, argv, reason) : undefined,
  };
}

/**
 * The exit code of a command the TypeScript engine handled (its output is already written), or
 * `undefined` when the Python bridge must run it.
 */
export async function runPorted(
  argv: readonly string[],
  options: WireOptions,
): Promise<number | undefined> {
  const base = options.env ?? process.env;
  const parsed = invocation(argv, base);
  const early = earlyProbe(argv, parsed, options);
  if (early !== undefined) return early.code;
  if (options.allowPython === false) return withoutPython(argv, parsed, options, base);
  const held = await runPrefixedSelectHold(argv, parsed.env, options, base);
  if (held !== undefined) return held;
  if (!hasRoutableCommand(parsed)) return undefined;
  return runRouted(argv, parsed, options, base);
}

async function runRouted(
  argv: readonly string[],
  parsed: ReturnType<typeof invocation> & { cmd: string },
  options: WireOptions,
  base: Env,
): Promise<number | undefined> {
  const started = Date.now();
  const read = options.read ?? readFile;
  const { cmd: command, env, globalHarness } = parsed;
  const follow = options.follow?.get(command);
  if (!ported.has(command) && follow === undefined) return undefined;
  const loaded = optedIn(argv, base, read, options);
  if (loaded === undefined) return undefined;
  const hybrid = loaded.engine === "hybrid";
  const cwd = options.cwd ?? process.cwd();
  const followed = follow !== undefined;
  const lockMeter = new LockMeter();
  const call = gate(parsed.argv, options, {
    env,
    cwd,
    hybrid,
    released: loaded.released,
    followed,
    started,
    meter: lockMeter,
  });
  const { answers, shadow, held, record } = call;
  if (!answers && !shadow) {
    if (command !== "probe" || globalHarness === undefined) record({ defer: held });
    return undefined;
  }
  const bridged = bridgeCall(argv, parsed.argv, command, shadow, options, { env: base, cwd, read });
  if (bridged.status === "exit") return bridged.code;
  if (bridged.status === "defer") return undefined;
  const { argv: runArgv, pythonPrefix: py } = bridged;
  if (ported.has(command)) {
    const probe =
      command === "probe" ? { original: argv, snapshot: bridged.probeSnapshot } : undefined;
    const scopedEnv =
      bridged.probeHarness === undefined
        ? env
        : { ...env, AGENT_ORCHESTRATION_HARNESS: bridged.probeHarness };
    const route = routeContext(loaded.assets, scopedEnv, options, probe);
    warnStaleOverride(routeCommand(command, route).warnings, options);
    // Only `hybrid` records.
    if (hybrid) route.lockMeter = lockMeter;
    const handled = await answer(runArgv, options, {
      route,
      env,
      cwd,
      py,
      globalHarness,
      ...call,
    });
    if (handled !== undefined) return handled;
  }
  return follow?.(runArgv.slice(1), { env, cwd, read, stderr: options.stderr ?? note }, py);
}
