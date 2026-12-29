import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import process from "node:process";

import type { Follow, WireOptions } from "../src/slice-router/wire.ts";
import {
  CLI_ENTRY,
  killedFor,
  portedForm,
  readsStdin,
  runsInProcess,
  runtimeFor,
  targetEntry,
  type CliCall,
  type Runtime,
} from "./in-process-eligibility.ts";
import {
  hostEnv,
  isolated,
  pinned,
  spawnPlace,
  Unenterable,
  type Sink,
} from "./in-process-isolation.ts";

export { CLI_ENTRY, runsInProcess };

export interface CliResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface PortedResult {
  readonly status: number | null | undefined;
  readonly stdout: string;
  readonly stderr: string;
}

interface Session {
  readonly runtime: Runtime;
  readonly sink: Sink;
  readonly deadline?: number | undefined;
}

interface Ran {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly expired: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

class NoPython extends Error {}
class Expired extends Error {}

const KILL_GRACE_MS = 500;

const left = (deadline: number | undefined): number | undefined =>
  deadline === undefined ? undefined : deadline - performance.now();

const timedOut = (error: Error | undefined): boolean =>
  error !== undefined && "code" in error && error.code === "ETIMEDOUT";

function started(args: readonly string[]): ChildProcessWithoutNullStreams {
  try {
    return spawn("python3", args, { env: process.env });
  } catch (error) {
    throw new NoPython("python3 did not start", { cause: error });
  }
}

function collected(
  child: ChildProcessWithoutNullStreams,
  budget: number | undefined,
): Promise<Ran> {
  const { promise, resolve } = Promise.withResolvers<Ran>();
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let expired = false;
  let kill: NodeJS.Timeout | undefined;
  const expire = (): void => {
    expired = true;
    child.kill("SIGTERM");
    kill = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    child.stdout.destroy();
    child.stderr.destroy();
  };
  const timer = budget === undefined ? undefined : setTimeout(expire, budget);
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
  child.stdin.on("error", () => undefined);
  child.on("error", () => undefined);
  child.stdin.end();
  child.once("close", (code, signal) => {
    clearTimeout(timer);
    clearTimeout(kill);
    resolve({
      code,
      signal,
      expired,
      stdout: Buffer.concat(stdout).toString("utf8"),
      stderr: Buffer.concat(stderr).toString("utf8"),
    });
  });
  return promise;
}

async function bridged(session: Session, argv: readonly string[]): Promise<number> {
  const budget = left(session.deadline);
  if (budget !== undefined && budget <= 0) throw new Expired();
  const child = started(["-I", session.runtime.bridge, "--cli", ...argv]);
  if (child.pid === undefined) {
    const failed = Promise.withResolvers<never>();
    child.once("error", (error) => failed.reject(new NoPython(error.message)));
    return failed.promise;
  }
  const done = await collected(child, budget);
  session.sink.stdout += done.stdout;
  session.sink.stderr += done.stderr;
  if (done.expired) throw new Expired();
  return session.runtime.exitStatus(done.code, done.signal);
}

function compared({ runtime, deadline }: Session): NonNullable<WireOptions["python"]> {
  return (argv) => {
    const budget = left(deadline);
    if (budget !== undefined && budget <= 0) throw new Expired();
    try {
      const done = spawnSync("python3", ["-I", runtime.bridge, "--cli", ...argv], {
        env: process.env,
        input: "",
        maxBuffer: 16 * 1024 * 1024,
        ...(budget === undefined ? {} : { timeout: Math.ceil(budget), killSignal: "SIGKILL" }),
      });
      if (timedOut(done.error)) throw new Expired();
      if (done.error !== undefined || done.status === null) return undefined;
      return { code: done.status, stdout: done.stdout, stderr: done.stderr };
    } catch (error) {
      if (error instanceof Expired) throw error;
      return undefined;
    }
  };
}

function options(session: Session): Partial<WireOptions> {
  const { runtime, sink } = session;
  const round: Follow = async (argv, ctx, prefix) => {
    const { followRound } = await runtime.loadFollowRound();
    return followRound(argv, ctx, (all) => bridged(session, [...(prefix ?? []), ...all]));
  };
  return {
    stdout: (text) => {
      sink.stdout += text;
    },
    stderr: (text) => {
      sink.stderr += text;
    },
    python: compared(session),
    follow: new Map([["review-round", round]]),
  };
}

async function portedCall(args: readonly string[], session: Session): Promise<number> {
  const argv = [...args];
  const { runtime } = session;
  const more = options(session);
  const selectCapture: { argvRejected?: true; bridged?: true } | undefined =
    runtime.splitSelectPrefix(argv) !== undefined ? {} : undefined;
  const done = await runtime.runNodePorted(argv, { ...more, selectCapture });
  if (done !== undefined) return done;
  if (selectCapture?.argvRejected === true) return bridged(session, argv);
  const prepared = runtime.prepareBridgeArgv(argv, {
    selectCapture,
    stdout: more.stdout,
    stderr: more.stderr,
  });
  if (prepared.status === "exit") return prepared.code;
  if (selectCapture !== undefined && prepared.argv.length > argv.length) {
    selectCapture.bridged = true;
    const held = await runtime.runNodePorted(argv, { ...more, selectCapture });
    if (held !== undefined) return held;
  }
  const code = await bridged(session, prepared.argv);
  if (code === 0) {
    try {
      prepared.afterSuccess?.();
    } catch {
      return code;
    }
  }
  return code;
}

async function timedCall(
  args: readonly string[],
  session: Session,
  timeout: number | undefined,
): Promise<number> {
  const deadline = timeout === undefined || timeout === 0 ? undefined : performance.now() + timeout;
  const code = await portedCall(args, { ...session, deadline });
  if (deadline !== undefined && performance.now() >= deadline) throw new Expired();
  return code;
}

function subprocess(args: readonly string[], call: CliCall): CliResult {
  const done = spawnSync(process.execPath, [call.entry ?? targetEntry(call), ...args], {
    ...spawnPlace(call),
    input: call.input,
    timeout: call.timeout,
    encoding: "utf8",
  });
  const status = timedOut(done.error) ? null : done.status;
  return { status, stdout: done.stdout, stderr: done.stderr };
}

export async function runCliInProcess(
  args: readonly string[],
  call: CliCall = {},
): Promise<CliResult> {
  const argv = [...args];
  const own = pinned(call);
  const load = runsInProcess(argv, own) ? runtimeFor(targetEntry(own)) : undefined;
  if (load === undefined) return subprocess(argv, own);
  const runtime = await load();
  if (!portedForm(runtime, argv)) return subprocess(argv, own);
  const sink: Sink = { stdout: "", stderr: "" };
  try {
    const status = await isolated(own, runtime, sink, () =>
      timedCall(argv, { runtime, sink }, own.timeout),
    );
    return { status, ...sink };
  } catch (error) {
    if (error instanceof Expired) return { status: null, ...sink };
    if (error instanceof NoPython || error instanceof Unenterable) return subprocess(argv, own);
    throw error;
  }
}

function portedSubprocess(
  args: readonly string[],
  call: Pick<CliCall, "cwd" | "env">,
): PortedResult {
  const wire = new URL("../src/slice-router/wire-node.ts", import.meta.url);
  const script = `import { runNodePorted } from ${JSON.stringify(wire.href)};
process.exitCode = (await runNodePorted(${JSON.stringify(args)}, { follow: new Map() })) ?? 97;`;
  const done = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
    ...spawnPlace(call),
    encoding: "utf8",
  });
  const status = done.status === 97 ? undefined : done.status;
  return { status, stdout: done.stdout, stderr: done.stderr };
}

export async function runPortedInProcess(
  args: readonly string[],
  call: Pick<CliCall, "cwd" | "env">,
): Promise<PortedResult> {
  const argv = [...args];
  const own = pinned(call);
  const subprocessOnly = killedFor(own.env ?? hostEnv()) || argv.some(readsStdin);
  const load = subprocessOnly ? undefined : runtimeFor(targetEntry(own));
  if (load === undefined) return portedSubprocess(argv, own);
  const runtime = await load();
  const sink: Sink = { stdout: "", stderr: "" };
  try {
    const status = await isolated(own, runtime, sink, () =>
      runtime.runNodePorted(argv, { ...options({ runtime, sink }), follow: new Map() }),
    );
    return { status, ...sink };
  } catch (error) {
    if (error instanceof Unenterable) return portedSubprocess(argv, own);
    throw error;
  }
}
