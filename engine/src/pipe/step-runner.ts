import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import cli from "../../contracts/cli-v1.json" with { type: "json" };
import { blankPathOption } from "../commands/shared/blank-path.ts";
import { isRpcResponse } from "../contracts.ts";
import { bridge, lossy, lossyEnvironment } from "../dispatcher.ts";
import { exitStatus } from "../exit-status.ts";
import { routeCommand } from "../slice-router/router.ts";
import { optedIn, readFile } from "../slice-router/wire-assets.ts";
import { REVALIDATED } from "./step-io.ts";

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

function allowsNode(command: string, argv: string[], env: NodeJS.ProcessEnv): boolean {
  const options = { defaultEngine: "ts" } as const;
  const loaded = optedIn(argv, env, readFile, options);
  if (loaded === undefined) return false;
  return (
    routeCommand(command, {
      ...options,
      assets: loaded.assets,
      env,
      nativeAvailable: false,
      nodeAvailable: true,
    }).runtime === "node"
  );
}

function eligible(command: string, args: string[], env: NodeJS.ProcessEnv): boolean {
  // Both child streams are pipes. Isolated Python ignores PYTHON_COLORS and
  // honors NO_COLOR before FORCE_COLOR, including on parser failures.
  if ((env.FORCE_COLOR ?? "") !== "" && (env.NO_COLOR ?? "") === "") return false;
  if (!allowsNode(command, args, env)) return false;
  // A step-specific assets file can add a pin but cannot undo a caller's rollback.
  for (const [i, arg] of args.entries()) {
    if (arg === "--") break;
    if (arg !== "--assets" && !arg.startsWith("--assets=")) continue;
    const path = arg === "--assets" ? args[i + 1] : arg.slice("--assets=".length);
    if (
      path === undefined ||
      path === "" ||
      !allowsNode(command, args, { ...env, AGENT_ORCHESTRATION_ASSETS: path })
    )
      return false;
  }
  return true;
}

function canDispatch(command: string, args: readonly string[]): boolean {
  // The pipe worker preserves keyed gate refusals. Keep other keyed steps, unknown
  // commands and blank snapshot paths on Python before a worker can commit.
  return (
    Object.hasOwn(cli.orch, command) &&
    !args.includes("--json") &&
    (REVALIDATED.has(command) ||
      !args.some((arg) => arg === "--idempotency-key" || arg.startsWith("--idempotency-key="))) &&
    !(
      command === "snapshot" && blankPathOption(args, ["--out", "--assets", "--repo", "--repo-dir"])
    )
  );
}

export function defaultRunner(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  backend: "python" | "ts" = "python",
): RawStepOutput {
  if (argv.some(lossy) || lossyEnvironment())
    return { exitCode: 2, stdout: "", stderr: "action: use UTF-8 arguments without U+FFFD" };
  const [command, ...args] = argv;
  const ts =
    backend === "ts" &&
    command !== undefined &&
    canDispatch(command, args) &&
    eligible(command, args, env);
  const params = { command, argv: args };
  const deadline = performance.now() + timeoutMs;
  const child = spawnSync(
    ts ? process.execPath : "python3",
    ts ? [worker, "--rpc-worker", "--pipe"] : ["-I", bridge, "--cli", ...argv],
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
