import { spawnSync } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";

import cli from "../../contracts/cli-v1.json" with { type: "json" };
import { isRpcResponse } from "../contracts.ts";
import { bridge } from "../dispatcher.ts";
import { exitStatus } from "../exit-status.ts";
import { lossy, lossyEnvironment } from "../rpc-wire.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BUFFER = 1024 * 1024;
const worker = fileURLToPath(new URL("../cli.ts", import.meta.url));
type RawStepOutput = { exitCode: number; stdout: string; stderr: string };

function workerOutput(child: import("node:child_process").SpawnSyncReturns<string>): RawStepOutput {
  try {
    if (child.status !== 0 || !child.stdout.endsWith("\n"))
      throw new Error("Incomplete worker response");
    const reply: unknown = JSON.parse(child.stdout);
    if (
      isRpcResponse(reply) &&
      reply.id === 1 &&
      "error" in reply &&
      reply.error.code === -32602 &&
      typeof reply.error.data === "string"
    )
      return { exitCode: 2, stdout: "", stderr: reply.error.data };
    if (isRpcResponse(reply) && reply.id === 1 && "result" in reply && "stdout" in reply.result)
      return {
        exitCode: reply.result.status,
        stdout: reply.result.stdout,
        stderr: reply.result.stderr,
      };
  } catch {
    // A damaged reply can follow a committed write.
  }
  return {
    exitCode: 1,
    stdout: "",
    stderr: child.stderr || "action: check history before retrying the step",
  };
}

export function defaultRunner(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  backend: "python" | "ts" = "python",
): RawStepOutput {
  if (argv.some(lossy) || lossyEnvironment())
    return { exitCode: 2, stdout: "", stderr: "action: use UTF-8 arguments without U+FFFD" };
  // RPC rejects unknown commands without argparse text and projects --json into an
  // object. Keep both on the CLI path before dispatch so the original bytes survive.
  const [command, ...args] = argv;
  const ts =
    backend === "ts" &&
    command !== undefined &&
    Object.hasOwn(cli.orch, command) &&
    !args.includes("--json");
  const params = { command, argv: args };
  const deadline = performance.now() + timeoutMs;
  const child = spawnSync(
    ts ? process.execPath : "python3",
    ts ? [worker, "--rpc-worker"] : ["-I", bridge, "--cli", ...argv],
    {
      input: ts
        ? "null\t" + JSON.stringify({ jsonrpc: "2.0", id: 1, method: "mutate", params }) + "\n"
        : undefined,
      env,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: DEFAULT_MAX_BUFFER,
    },
  );
  if (child.error) {
    const code = (child.error as NodeJS.ErrnoException).code;
    if (code === "ETIMEDOUT")
      return {
        exitCode: 124,
        stdout: child.stdout,
        stderr: `action: step timed out after ${timeoutMs}ms; clear lock or retry`,
      };
    return { exitCode: 1, stdout: "", stderr: child.error.message };
  }
  if (ts) {
    if (child.status !== 0 || child.stdout !== '{"status":"defer"}\n') return workerOutput(child);
    const left = timeoutMs === 0 ? 0 : Math.floor(deadline - performance.now());
    if (timeoutMs !== 0 && left <= 0)
      return { exitCode: 124, stdout: "", stderr: "action: step timed out" };
    return defaultRunner(argv, env, left);
  }
  return {
    exitCode: exitStatus(child.status, child.signal),
    stdout: child.stdout,
    stderr: child.stderr,
  };
}
