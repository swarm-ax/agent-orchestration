import { Buffer } from "node:buffer";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { isAbsolute, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { exitStatus } from "./exit-status.ts";
import { emitReply, lossy, lossyEnvironment } from "./rpc-wire.ts";
import { BRIDGE_UNAVAILABLE, present, selfEntry } from "./self-entry.ts";
import { skillFile } from "./skill-dir.ts";
import { feedStdin, giveStdin, stdinTaken } from "./stdin-handover.ts";

/** @public Compatibility exports for existing dispatcher callers. */
export { emitReply, engineDir, lossy, lossyEnvironment } from "./rpc-wire.ts";

export const bridge = fileURLToPath(new URL("../bridge.py", import.meta.url));

// The downloaded bundle ships no bridge.py, so it hands over like the native binary does.
function packaged(native: boolean | undefined): boolean {
  return native === true || selfEntry().endsWith(".mjs");
}

/** `python3 -I <these> <argv>` answers a command; without `bridge.py` the installed `orch.py` does. */
export function cliArgs(env: NodeJS.ProcessEnv): string[] {
  return present(bridge)
    ? [bridge, "--cli"]
    : [env.AO_PYTHON_CLI ?? skillFile("scripts/orch.py", env)];
}

function bridgePath(native: boolean): string {
  const dir = process.env.AO_ENGINE_DIR ?? "";
  return native && isAbsolute(dir) ? join(dir, "bridge.py") : bridge;
}

export function dispatch(argv: string[], input?: Buffer, native?: boolean): number | undefined {
  return launch(argv, input, native, () => undefined);
}

/**
 * `dispatch` for a caller that runs after Python (the review-round lineage bridge, #617): the same
 * spawn and signal forwarding, and a promise of the exit status `dispatch` leaves in
 * `process.exitCode`, settled once the child closes.
 */
export function dispatchAndWait(argv: string[], native?: boolean): Promise<number> {
  return new Promise((resolve) => {
    const refused = launch(argv, undefined, native, resolve);
    if (refused !== undefined) resolve(refused);
  });
}

type Settled = (status: number) => void;

function pythonArgs(argv: readonly string[], native: boolean | undefined): string[] {
  const handover = packaged(native);
  const path = bridgePath(handover);
  const cli = process.env.AO_PYTHON_CLI ?? "";
  if (argv.length === 1 && argv[0] === "--rpc") return ["-I", path];
  return handover && isAbsolute(cli) ? ["-I", cli, ...argv] : ["-I", path, "--cli", ...argv];
}

export interface Captured {
  code: number;
  stdout: Buffer;
  stderr: Buffer;
}

/**
 * The command `dispatch` would run, with its output collected: for a command that writes nothing,
 * which the caller may run again. `undefined` when it did not run to an exit code.
 */
export function captureDispatch(
  argv: readonly string[],
  native?: boolean,
  stdout: "pipe" | "inherit" = "pipe",
): Captured | undefined {
  try {
    const done = spawnSync("python3", pythonArgs(argv, native), {
      env: process.env,
      stdio: ["inherit", stdout, "pipe"],
      maxBuffer: 16 * 1024 * 1024,
    });
    if (done.error !== undefined || done.status === null) return undefined;
    return {
      code: done.status,
      stdout: stdout === "inherit" ? Buffer.alloc(0) : done.stdout,
      stderr: done.stderr,
    };
  } catch {
    return undefined;
  }
}

function launch(
  argv: string[],
  input: Buffer | undefined,
  native: boolean | undefined,
  settled: Settled,
): number | undefined {
  if (argv.some(lossy) || lossyEnvironment()) {
    console.error(
      "action: use UTF-8 arguments and environment without U+FFFD or run python3 skills/agent-orchestration/scripts/orch.py directly",
    );
    return 2;
  }
  const rpc = argv.length === 1 && argv[0] === "--rpc";
  const args = pythonArgs(argv, native);
  if (rpc && !present(args[1] ?? "")) {
    const error = { code: -32000, message: BRIDGE_UNAVAILABLE };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error }) + "\n");
    return 1;
  }
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  let child: ChildProcess | undefined;
  let cancelled: number | undefined;
  const forward = (signal: NodeJS.Signals): void => {
    if (child === undefined) cancelled ??= exitStatus(null, signal);
    else child.kill(signal);
  };
  const cleanup = (): void => {
    for (const name of signals) process.off(name, forward);
  };
  for (const signal of signals) process.on(signal, forward);
  const start = (): void => {
    if (cancelled !== undefined) {
      cleanup();
      process.exitCode = cancelled;
      settled(cancelled);
      return;
    }
    try {
      child = spawn("python3", args, {
        env: process.env,
        stdio: [input || stdinTaken() ? "pipe" : "inherit", rpc ? "pipe" : "inherit", "inherit"],
      });
    } catch (error) {
      cleanup();
      spawnFailure(rpc, error);
      settled(1);
      return;
    }
    child.stdin?.on("error", () => {
      /* Child exit determines the command status. */
    });
    if (input) giveStdin(child, input);
    else if (stdinTaken()) feedStdin(child);
    readChild(child, rpc, cleanup, settled);
  };
  setImmediate(() => setImmediate(start));
  return undefined;
}

function noPythonAction(): string {
  return `action: Python is unavailable for this command. Install python3, or follow ${skillFile("references/no-python.md")}`;
}

function spawnFailure(rpc: boolean, cause: unknown): void {
  console.error("Cannot run Python dispatcher:", cause instanceof Error ? cause.message : cause);
  if (rpc) {
    const error = { code: -32603, message: "Cannot start Python dispatcher" };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error }) + "\n");
  } else if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
    console.error(noPythonAction());
  }
  process.exitCode = 1;
}

function readChild(child: ChildProcess, rpc: boolean, cleanup: () => void, settled: Settled): void {
  let output = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
    output += chunk;
  });
  child.once("error", (error) => {
    spawnFailure(rpc && child.pid === undefined, error);
  });
  child.once("close", (code, signal) => {
    cleanup();
    if (process.exitCode === undefined) process.exitCode = exitStatus(code, signal);
    if (rpc && process.exitCode === 0) emitReply(output);
    const status = process.exitCode;
    settled(typeof status === "number" ? status : exitStatus(code, signal));
  });
}
