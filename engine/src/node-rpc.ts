import { statSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { buffer } from "node:stream/consumers";

import { checkRpcEngine, refuseBytes, rpcDispatch, settings } from "./daemon-rpc.ts";
import { dispatch } from "./dispatcher.ts";
import { guardedRequest, pythonBlocked, rpcAdvice } from "./rpc-keyed-guard.ts";
import { emitReply, lossyEnvironment } from "./rpc-wire.ts";
import { routeCommand, runtimeSettings } from "./slice-router/router.ts";
import {
  encodingProblem,
  knownAssetsPath,
  readFile,
  wireAssets,
} from "./slice-router/wire-assets.ts";

type Env = NodeJS.ProcessEnv;
const options = { defaultEngine: "ts" } as const;

function engineErrorText(reason: string): string {
  return `error: ${reason}; action: set preferences.runtime.engine to ts, hybrid, or python, or unset it, and retry`;
}

function loadRouted(
  command: string,
  env: Env,
  cwd: string,
  onInvalidEngine: (message: string) => void,
): boolean {
  const path = knownAssetsPath(env);
  if (path === undefined) return false;
  try {
    const abs = resolve(cwd, path);
    if (!statSync(abs, { throwIfNoEntry: false })) {
      const loaded = wireAssets(abs, readFile);
      if ("error" in loaded) return false;
      const host = { env, nativeAvailable: false, nodeAvailable: true };
      return (
        routeCommand(command, { ...options, ...host, assets: loaded.assets }).runtime === "node"
      );
    }
    const loaded = wireAssets(abs, readFile);
    if ("error" in loaded) return false;
    const parsed = runtimeSettings(loaded.assets, env, options);
    if (parsed.error !== null) {
      if (parsed.error.includes("preferences.runtime.engine"))
        onInvalidEngine(engineErrorText(parsed.error));
      return false;
    }
    if (parsed.engine === "python") return false;
    // `hybrid` is treated as an alias of `ts`: never refused, Python fallback only if a step defers.
    const host = { env, nativeAvailable: false, nodeAvailable: true };
    return routeCommand(command, { ...options, ...host, assets: loaded.assets }).runtime === "node";
  } catch {
    return false;
  }
}

function permitsEnv(argv: readonly string[], env: Env): boolean {
  if ((env.FORCE_COLOR ?? "") !== "" && (env.NO_COLOR ?? "") === "") return false;
  const backend = env.AO_DAEMON_BACKEND ?? "";
  if (backend !== "" && backend !== "ts") return false;
  const aoEngine = env.AO_ENGINE ?? "";
  if (aoEngine !== "" && aoEngine !== "ts" && aoEngine !== "hybrid") return false;
  return encodingProblem(argv, env) === undefined;
}

function nodePermits(
  command: string,
  argv: readonly string[],
  env: Env,
  onInvalidEngine: (message: string) => void,
): boolean {
  if (!permitsEnv(argv, env)) return false;
  if (!loadRouted(command, env, ".", onInvalidEngine)) return false;
  for (const [i, arg] of argv.entries()) {
    if (arg === "--") break;
    if (arg !== "--assets" && !arg.startsWith("--assets=")) continue;
    const path = arg === "--assets" ? argv[i + 1] : arg.slice("--assets=".length);
    if (path === undefined || path === "") return false;
    if (!loadRouted(command, { ...env, AGENT_ORCHESTRATION_ASSETS: path }, ".", onInvalidEngine))
      return false;
  }
  return true;
}

export async function nodeRpc(): Promise<number | undefined> {
  if ((await settings()).enabled) return rpcDispatch();
  if (lossyEnvironment()) return dispatch(["--rpc"]);
  const engineProblem = checkRpcEngine(process.env);
  if (engineProblem !== undefined) {
    const input = await buffer(process.stdin);
    if (engineProblem.kind === "unknown" || process.env.AO_ALLOW_PYTHON === "0")
      return refuseBytes(input, engineProblem.message);
    return dispatch(["--rpc"], input);
  }
  const input = await buffer(process.stdin);
  const noPython = process.env.AO_ALLOW_PYTHON === "0";
  const state: { invalidEngine?: string } = {};
  const { executeRpc } = await import("./rpc-executor.ts");
  const { permits } = await import("./rpc-backend.ts");
  const reply = executeRpc(input, null, (command, argv) => {
    if (process.env.AO_ENGINE !== "hybrid" && permits(command, argv, process.env)) return true;
    return nodePermits(command, argv, process.env, (message) => {
      state.invalidEngine ??= message;
    });
  });
  if (state.invalidEngine !== undefined) return refuseBytes(input, state.invalidEngine);
  if (reply === undefined) {
    if (guardedInput(input) && pythonBlocked(process.env)) return refuseBytes(input, rpcAdvice);
    if (noPython)
      return refuseBytes(
        input,
        "error: step deferred to Python; action: AO_ALLOW_PYTHON=0 blocks Python fallback for orch rpc; unset AO_ALLOW_PYTHON or use a supported TypeScript form",
      );
    return dispatch(["--rpc"], input);
  }
  if (reply !== "") emitReply(reply + "\n");
  return process.exitCode === 1 ? 1 : 0;
}

function guardedInput(input: Buffer): boolean {
  try {
    return guardedRequest(JSON.parse(input.toString("utf8")));
  } catch {
    return false;
  }
}
