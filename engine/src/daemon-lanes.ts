import process from "node:process";

import { engineId, engineRoot, engineVersion, scriptsId } from "./daemon-checkout.ts";
import * as df from "./daemon-frames.ts";
import {
  classifyLane,
  parseLane2TimeoutMs,
  parseStrictInt,
  shouldSplitLaneBatch,
} from "./daemon-lane-classify.ts";
import { assets, settings } from "./daemon-rpc.ts";

export { LanePool, rpcErrorReply } from "./daemon-pool.ts";
export { classifyLane, settings, shouldSplitLaneBatch };

const defaultMaxWorkers = 2;
const maxWorkersLimit = 16;

export type Frame = {
  jsonrpc?: unknown;
  id?: unknown;
  params?: unknown;
  method?: unknown;
  engine_version?: unknown;
  engine_id?: unknown;
  scripts_id?: unknown;
  engine_root?: unknown;
  cwd?: unknown;
  assets?: unknown;
  python?: unknown;
  context?: unknown;
};

export function frame(line: string): Frame {
  try {
    const value: unknown = JSON.parse(line);
    if (value !== null && typeof value === "object") return value;
  } catch {
    /* The dispatcher reports parse errors. */
  }
  return {};
}

// Python and the loader read these only at startup.
const startupOnly = ["LANG", "LC_ALL", "LC_CTYPE", "LD_LIBRARY_PATH", "LD_PRELOAD", "PYTHONTZPATH"];
function sameStartup(context: unknown): boolean {
  return (
    df.validContext(context) && startupOnly.every((key) => context.env[key] === process.env[key])
  );
}

export function matchesCaller(request: Frame, python?: string, requirePy = true): boolean {
  return (
    request.engine_version === engineVersion &&
    request.engine_id === engineId &&
    request.scripts_id === scriptsId &&
    request.engine_root === engineRoot &&
    (request.context === undefined ||
      (request.assets !== undefined &&
        (!requirePy || (python !== undefined && request.python === python)) &&
        sameStartup(request.context))) &&
    (request.cwd === undefined || df.validCwd(request.cwd)) &&
    (request.assets === undefined || request.assets === assets())
  );
}

export function controlFrame(request: Frame): boolean {
  return (
    request.jsonrpc === "2.0" &&
    (request.method === "daemon.hello" || request.method === "daemon.health")
  );
}

function parseLane2MaxWorkers(raw: string | undefined): number {
  const value = parseStrictInt(raw, defaultMaxWorkers);
  if (!Number.isInteger(value) || value < 1 || value > maxWorkersLimit)
    throw new Error(
      `Invalid Lane 2 worker cap; action: set AO_LANE2_MAX_WORKERS to an integer from 1 to ${maxWorkersLimit}`,
    );
  return value;
}

export function parseDaemonLimits(
  config: { idle: number; port?: number },
  seconds?: string,
  httpPort?: string,
  env: NodeJS.ProcessEnv = process.env,
): { idle: number; port: number | undefined; lane2MaxWorkers: number; lane2TimeoutMs: number } {
  const idle = Number(seconds ?? config.idle);
  const port = httpPort === undefined ? config.port : Number(httpPort);
  if (
    port !== undefined &&
    (!Number.isInteger(port) ||
      port < 0 ||
      port > 65535 ||
      (httpPort !== undefined && String(port) !== httpPort))
  )
    throw new Error(
      "Invalid HTTP port; action: set --http-port or preferences.daemon.http_port to an integer from 0 to 65535",
    );
  if (!Number.isSafeInteger(idle) || idle <= 0 || idle > 2147483)
    throw new Error(
      "Invalid idle seconds; action: set --idle-seconds or preferences.daemon.idle_exit_seconds to an integer from 1 to 2147483",
    );
  return {
    idle,
    port,
    lane2MaxWorkers: parseLane2MaxWorkers(env.AO_LANE2_MAX_WORKERS),
    lane2TimeoutMs: parseLane2TimeoutMs(env.AO_LANE2_TIMEOUT_MS),
  };
}
