import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";

import { assets } from "./assets-path.ts";
import { record } from "./contracts.ts";
import type { Settings } from "./daemon-settings.ts";
import { dispatch } from "./dispatcher.ts";
import { guardedInput, pythonBlocked, rpcAdvice } from "./rpc-keyed-guard.ts";
import { emitReply, engineDir, lossy, lossyEnvironment } from "./rpc-wire.ts";
import { runtimeSettings } from "./slice-router/router.ts";
import { readFile, wireAssets } from "./slice-router/wire-assets.ts";

export { assets };

const KNOWN_ENGINES = new Set(["ts", "hybrid", "python"]);
const KNOWN_DAEMON_BACKENDS = new Set(["ts", "python"]);

function safeId(value: unknown): string | number | null {
  if (!record(value) || !Object.hasOwn(value, "id")) return null;
  const id = value.id;
  if (typeof id === "string") return id;
  return typeof id === "number" && Number.isFinite(id) && Math.abs(id) <= Number.MAX_SAFE_INTEGER
    ? id
    : null;
}

function isNotification(value: unknown): boolean {
  return (
    record(value) &&
    value.jsonrpc === "2.0" &&
    typeof value.method === "string" &&
    !Object.hasOwn(value, "id")
  );
}

/** Emit a JSON-RPC -32000 refusal preserving safe ids and keeping notifications silent. */
export function refuseBytes(input: Buffer, message: string): number {
  const raw = input.toString("utf8");
  const entry = (id: string | number | null) => ({
    jsonrpc: "2.0",
    id,
    error: { code: -32000, message },
  });
  let parsed: unknown;
  let valid = !lossy(raw);
  if (valid) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      valid = false;
    }
  }
  if (!valid) {
    process.stdout.write(JSON.stringify(entry(null)) + "\n");
    return 1;
  }
  if (Array.isArray(parsed) && parsed.length > 0) {
    const replies = parsed
      .filter((item) => !isNotification(item))
      .map((item) => entry(safeId(item)));
    if (replies.length > 0) process.stdout.write(JSON.stringify(replies) + "\n");
    return 1;
  }
  if (!isNotification(parsed)) process.stdout.write(JSON.stringify(entry(safeId(parsed))) + "\n");
  return 1;
}

async function readStdinBytes(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) if (Buffer.isBuffer(chunk)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

function nativeRpcRefusal(reason: string): string {
  return `error: ${reason}; action: run skills/agent-orchestration/scripts/orch --rpc on Node 26+ (this native binary cannot run local RPC without Python)`;
}

function rpcPythonRefusal(reason: string): string {
  return `error: ${reason}; action: unset AO_ALLOW_PYTHON or run a supported TypeScript form via scripts/orch --rpc`;
}

function rpcEngineError(reason: string): string {
  return `error: ${reason}; action: set AO_ENGINE to ts, hybrid, or python (and AO_DAEMON_BACKEND to ts or python), or unset them, and retry`;
}

export function checkRpcEngine(
  env: NodeJS.ProcessEnv,
): { kind: "unknown" | "python"; message: string } | undefined {
  const noPython = env.AO_ALLOW_PYTHON === "0";
  const aoEngine = env.AO_ENGINE ?? "";
  if (aoEngine !== "" && !KNOWN_ENGINES.has(aoEngine))
    return { kind: "unknown", message: rpcEngineError(`invalid AO_ENGINE value: ${aoEngine}`) };
  const daemonBackend = env.AO_DAEMON_BACKEND ?? "";
  if (daemonBackend !== "" && !KNOWN_DAEMON_BACKENDS.has(daemonBackend))
    return {
      kind: "unknown",
      message: rpcEngineError(`invalid AO_DAEMON_BACKEND value: ${daemonBackend}`),
    };
  if (noPython && (aoEngine === "python" || daemonBackend === "python"))
    return {
      kind: "python",
      message: rpcPythonRefusal(
        aoEngine === "python"
          ? "AO_ENGINE=python requested while AO_ALLOW_PYTHON=0"
          : "AO_DAEMON_BACKEND=python requested while AO_ALLOW_PYTHON=0",
      ),
    };
  try {
    const path = assets();
    const text = readFileSync(path, "utf8");
    if (!text.includes("engine")) return undefined;
    const loaded = wireAssets(path, readFile);
    if ("error" in loaded) return undefined;
    const parsed = runtimeSettings(loaded.assets, env, {
      defaultEngine: "ts",
      allowPython: !noPython,
    });
    if (parsed.error === null) return undefined;
    if (parsed.error.includes("preferences.runtime.engine"))
      return { kind: "unknown", message: rpcEngineError(parsed.error) };
    if (noPython && parsed.error.includes("Python is unavailable"))
      return {
        kind: "python",
        message: rpcPythonRefusal(
          "preferences.runtime.engine=python requested while AO_ALLOW_PYTHON=0",
        ),
      };
  } catch {
    return undefined;
  }
  return undefined;
}

export async function settings(server = false, cache = true): Promise<Settings> {
  const defaults: Settings = {
    enabled: false,
    idle: 1800,
    capacity: 4096,
    delay: 2,
    durable: false,
  };
  if (process.env.AO_NO_DAEMON === "1") return defaults;
  try {
    const input = readFileSync(assets(), "utf8");
    if (
      !input.includes("daemon") ||
      (!server &&
        !input.split("\n").some((line) => {
          if (!line.slice(0, line.indexOf(":")).includes("mode")) return false;
          const value = line.slice(line.indexOf(":") + 1).trimStart();
          return (
            value.startsWith("on") ||
            value.startsWith("auto") ||
            value.startsWith('"') ||
            value.startsWith("'")
          );
        }))
    )
      return defaults;
    const { parsedSettings } = await import("./daemon-settings.ts");
    return parsedSettings(input, cache);
  } catch (error) {
    if (
      server &&
      error instanceof Error &&
      error.message.includes("action: set preferences.daemon.")
    )
      throw error;
    return defaults;
  }
}

// A lost reply can follow a committed write. Keep unkeyed mutations local.
function retryable(request: unknown): boolean {
  if (Array.isArray(request)) return request.every(retryable);
  if (!record(request) || request.method !== "mutate") return true;
  const params = request.params;
  if (!record(params) || !Array.isArray(params.argv)) return false;
  return params.argv.some(
    (arg: unknown) =>
      typeof arg === "string" &&
      (arg === "--idempotency-key" || arg.startsWith("--idempotency-key=")),
  );
}

export function keyed(request: unknown): boolean {
  return record(request) && request.method === "mutate" && retryable(request);
}

export async function rpcDispatch(
  native?: boolean,
  buffered?: Buffer,
): Promise<number | undefined> {
  const noPython = process.env.AO_ALLOW_PYTHON === "0";
  if (lossyEnvironment()) return dispatch(["--rpc"], undefined, native);
  const engineProblem = checkRpcEngine(process.env);
  if (engineProblem !== undefined && (engineProblem.kind === "unknown" || noPython))
    return refuseBytes(buffered ?? (await readStdinBytes()), engineProblem.message);
  const input = buffered ?? (await readStdinBytes());
  const guarded = guardedInput(input);
  if (guarded && pythonBlocked(process.env)) return refuseBytes(input, rpcAdvice);
  if (buffered === undefined && !(await settings(false, !guarded)).enabled) {
    if (noPython)
      return refuseBytes(
        input,
        native === true
          ? nativeRpcRefusal("daemon is disabled")
          : rpcPythonRefusal("daemon is disabled and Python fallback is blocked"),
      );
    return dispatch(["--rpc"], input, native);
  }
  return dispatchInput(input, noPython, native);
}

async function dispatchInput(input: Buffer, noPython: boolean, native?: boolean) {
  const raw = input.toString("utf8");
  const blocked = (reason: string): number =>
    refuseBytes(input, native === true ? nativeRpcRefusal(reason) : rpcPythonRefusal(reason));
  if (!lossy(raw)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return noPython
        ? blocked("request cannot be parsed locally for daemon RPC")
        : dispatch(["--rpc"], input, native);
    }
    if (!retryable(parsed))
      return noPython
        ? blocked("unkeyed mutation must run locally")
        : dispatch(["--rpc"], input, native);
    let reply: string | undefined;
    if (native === true) {
      const client = await import("./daemon-client.ts");
      let identity: ReturnType<typeof client.checkoutIdentity>;
      try {
        identity = client.checkoutIdentity(engineDir(true));
      } catch {
        return noPython
          ? blocked("daemon identity is unavailable")
          : dispatch(["--rpc"], input, native);
      }
      reply = await client.remote(raw, identity);
    } else {
      const { remote } = await import("./daemon-checkout.ts");
      reply = await remote(raw);
    }
    if (reply !== undefined) {
      emitReply(reply, true);
      return process.exitCode === 1 ? 1 : 0;
    }
  }
  return noPython
    ? blocked(lossy(raw) ? "request contains invalid UTF-8" : "daemon is unavailable")
    : dispatch(["--rpc"], input, native);
}
