import { Buffer } from "node:buffer";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { dirname, isAbsolute, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { daemonReply, isRpcResponse } from "./contracts.ts";
import { exitStatus } from "./exit-status.ts";
import { skillFile } from "./skill-dir.ts";
import { stdinForPython } from "./stdin-handover.ts";

export const bridge = fileURLToPath(new URL("../bridge.py", import.meta.url));

function bridgePath(native?: boolean): string {
  const dir = process.env.AO_ENGINE_DIR ?? "";
  return native === true && isAbsolute(dir) ? join(dir, "bridge.py") : bridge;
}

/** The directory of the bridge in use, normalized the same way. */
export function engineDir(native?: boolean): string {
  return dirname(bridgePath(native));
}

function recoverId(reply: unknown): string | number | null {
  if (typeof reply !== "object" || reply === null || !("id" in reply)) return null;
  const id = reply.id;
  if (typeof id === "string") return id;
  return typeof id === "number" && Number.isFinite(id) && Math.abs(id) <= Number.MAX_SAFE_INTEGER
    ? id
    : null;
}

export function emitReply(raw: string, daemon = false): void {
  if (raw === "") return;
  let reply: unknown = null;
  try {
    reply = JSON.parse(raw);
    if (
      Array.isArray(reply)
        ? reply.length > 0 && reply.every(isRpcResponse)
        : isRpcResponse(reply) || (daemon && daemonReply(reply))
    ) {
      process.stdout.write(raw);
      return;
    }
  } catch {
    reply = null;
  }
  const error = {
    code: -32603,
    message: "Invalid dispatcher reply. The command may have run. Check history before retrying.",
  };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: recoverId(reply), error }) + "\n");
  process.exitCode = 1;
}

export function lossy(value: string): boolean {
  return value.includes("\uFFFD") || Buffer.from(value, "utf8").toString("utf8") !== value;
}

export function lossyEnvironment(): boolean {
  return (
    Object.getOwnPropertyNames(process.env).some(lossy) ||
    Object.entries(process.env).some(
      ([key, value]) => lossy(key) || value === undefined || lossy(value),
    )
  );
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
  const path = bridgePath(native);
  const cli = process.env.AO_PYTHON_CLI ?? "";
  if (argv.length === 1 && argv[0] === "--rpc") return ["-I", path];
  return native === true && isAbsolute(cli) ? ["-I", cli, ...argv] : ["-I", path, "--cli", ...argv];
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
  given: Buffer | undefined,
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
  // Before the signal handlers: a wait for the rest of the input must stay interruptible.
  const input = given ?? stdinForPython();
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
        stdio: [input ? "pipe" : "inherit", rpc ? "pipe" : "inherit", "inherit"],
      });
    } catch (error) {
      cleanup();
      spawnFailure(rpc, error);
      settled(1);
      return;
    }
    if (input) {
      child.stdin?.on("error", () => {
        /* Child exit determines the command status. */
      });
      child.stdin?.end(input);
    }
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
