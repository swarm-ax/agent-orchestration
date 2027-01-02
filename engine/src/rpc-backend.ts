import { statSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";

import { record } from "./contracts.ts";
import { keyed } from "./daemon-rpc.ts";
import { envBackend, type Backend } from "./env-backend.ts";
import { routeCommand, runtimeSettings } from "./slice-router/router.ts";
import {
  encodingProblem,
  knownAssetsPath,
  readFile,
  wireAssets,
} from "./slice-router/wire-assets.ts";

type Env = NodeJS.ProcessEnv;
const options = { defaultEngine: "ts" } as const;

let last: { key: string; loaded: ReturnType<typeof wireAssets> } | undefined;
/** Parsing takes milliseconds, so a daemon keeps the last file until it changes. */
function load(path: string): ReturnType<typeof wireAssets> {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat === undefined) return wireAssets(path, readFile);
  const key = `${path}\0${stat.dev}\0${stat.ino}\0${stat.size}\0${stat.mtimeNs}\0${stat.ctimeNs}`;
  if (last?.key !== key) last = { key, loaded: wireAssets(path, readFile) };
  return last.loaded;
}

function runtimeAssets(env: Env, cwd: string): { assets: unknown } | undefined {
  const path = knownAssetsPath(env);
  if (path === undefined) return undefined;
  try {
    const loaded = load(resolve(cwd, path));
    return "error" in loaded ? undefined : loaded;
  } catch {
    return undefined;
  }
}

function tsAssets(env: Env, cwd: string): { assets: unknown } | undefined {
  const loaded = runtimeAssets(env, cwd);
  if (loaded === undefined) return undefined;
  const { engine, error } = runtimeSettings(loaded.assets, env, options);
  return error === null && engine !== "python" ? loaded : undefined;
}

function routed(command: string, env: Env, cwd: string): boolean {
  const loaded = tsAssets(env, cwd);
  if (loaded === undefined) return false;
  const host = { env, nativeAvailable: false, nodeAvailable: true };
  return routeCommand(command, { ...options, ...host, assets: loaded.assets }).runtime === "node";
}

function* assetOverrides(argv: readonly string[]): Iterable<string | undefined> {
  for (const [i, arg] of argv.entries()) {
    if (arg === "--") break;
    if (arg === "--assets") yield argv[i + 1];
    else if (arg.startsWith("--assets=")) yield arg.slice("--assets=".length);
  }
}

/** Whether TypeScript may try this call. A step's own `--assets` can add a pin, never undo one. */
export function permits(command: string, argv: readonly string[], env: Env, cwd = "."): boolean {
  // Isolated Python ignores PYTHON_COLORS and honors NO_COLOR before FORCE_COLOR, even in usage.
  if ((env.FORCE_COLOR ?? "") !== "" && (env.NO_COLOR ?? "") === "") return false;
  if (envBackend(env) !== "ts" || encodingProblem(argv, env) !== undefined) return false;
  if (!routed(command, env, cwd)) return false;
  for (const path of assetOverrides(argv)) {
    if (path === undefined || path === "") return false;
    if (!routed(command, { ...env, AGENT_ORCHESTRATION_ASSETS: path }, cwd)) return false;
  }
  return true;
}

function requestCommand(request: unknown): { command: string; argv: string[] } | undefined {
  if (!record(request) || (request.method !== "query" && request.method !== "mutate")) return;
  if (!record(request.params)) return;
  const { command, argv = [] } = request.params;
  if (typeof command !== "string" || !Array.isArray(argv)) return;
  if (!argv.every((arg: unknown): arg is string => typeof arg === "string")) return;
  return { command, argv };
}

export function permitsRequest(request: unknown, env: Env, cwd?: string): boolean {
  if (Array.isArray(request)) return request.every((item) => permitsRequest(item, env, cwd));
  const call = requestCommand(request);
  return call !== undefined && permits(call.command, call.argv, env, cwd);
}

function engineError(env: Env, cwd: string): string | undefined {
  const assets = runtimeAssets(env, cwd)?.assets;
  const { engine, error } = runtimeSettings(assets, env, options);
  if (error !== null) return "Invalid runtime settings; action: " + error;
  if (engine === "python" && env.AO_ALLOW_PYTHON === "0")
    return "Python is disabled by AO_ALLOW_PYTHON=0; action: remove the Python engine pin or unset AO_ALLOW_PYTHON to use Python";
  return undefined;
}

/** Validate the effective MCP runtime, including assets named in the call. */
export function requestEngineError(request: unknown, env: Env, cwd = "."): string | undefined {
  const error = engineError(env, cwd);
  if (error !== undefined) return error;
  for (const path of assetOverrides(requestCommand(request)?.argv ?? [])) {
    if (path === undefined || path === "") continue;
    const invalid = engineError({ ...env, AGENT_ORCHESTRATION_ASSETS: path }, cwd);
    if (invalid !== undefined) return invalid;
  }
  return undefined;
}

const NO_PYTHON =
  "This call requires Python; action: use a TypeScript-supported command, or unset AO_ALLOW_PYTHON for the caller and the daemon";

/** The preference that a daemon started with durability off may have missed. `--assets` never sets it. */
function durabilityOn(env: Env, cwd: string): boolean {
  let value = runtimeAssets(env, cwd)?.assets;
  for (const key of ["preferences", "daemon", "durability"])
    value = record(value) ? value[key] : undefined;
  return value === "on";
}

export type CallPlan = {
  /** Reply with this before any effect. */
  error: string | undefined;
  /** The daemon's main worker may take the call. */
  shared: boolean;
  /** A pin or a setting sends the call to Python. */
  python: boolean;
  /** Set when `AO_ALLOW_PYTHON=0`: the refusal for a call that only Python can answer. */
  noPython: string | undefined;
  /** The call needs the sync barrier, whatever durability the daemon started with. */
  durable: boolean;
};

/** Plan a daemon line, `<context>\t<request>`, in its caller's environment. */
export function planLine(
  line: string,
  request: unknown,
  daemon: { backend: Backend; pins: boolean; durable: boolean },
): CallPlan {
  const context: unknown = JSON.parse(line.slice(0, line.indexOf("\t")));
  const caller = record(context) ? context : {};
  const env = record(caller.env) ? (caller.env as Env) : process.env;
  const cwd = typeof caller.cwd === "string" ? caller.cwd : ".";
  const items: unknown[] = Array.isArray(request) ? request : [request];
  const noPython = env.AO_ALLOW_PYTHON === "0" ? NO_PYTHON : undefined;
  const ts = daemon.backend === "ts";
  let error = ts ? undefined : noPython;
  if (daemon.pins || !ts) for (const item of items) error ??= requestEngineError(item, env, cwd);
  // TypeScript also answers a malformed request, but only Python's wording is the reference.
  const allowed = (item: unknown) =>
    requestCommand(item) === undefined ? noPython !== undefined : permitsRequest(item, env, cwd);
  const python = daemon.pins && !items.every(allowed);
  const durable = daemon.durable || (items.some(keyed) && durabilityOn(env, cwd));
  // A Python main worker cannot add a barrier it did not start with.
  return {
    error,
    python,
    noPython,
    durable,
    shared: !python && (ts || durable === daemon.durable),
  };
}

/**
 * An exact `AO_DAEMON_BACKEND=ts` wins and ignores the pins, as before it was the default. A
 * default daemon checks each call's pins. Invalid settings stop the start before any effect.
 */
export function daemonBackend(env: Env): { backend: Backend; pins: boolean } {
  const chosen = env.AO_DAEMON_BACKEND ?? "";
  if (chosen === "ts") return { backend: "ts", pins: false };
  if (chosen !== "" && chosen !== "python")
    throw new Error(
      "Invalid AO_DAEMON_BACKEND; action: unset AO_DAEMON_BACKEND or use ts or python",
    );
  const error = engineError(env, ".");
  if (error !== undefined) throw new Error(error);
  const noPython = env.AO_ALLOW_PYTHON === "0";
  if (noPython && envBackend(env) !== "ts")
    throw new Error(
      "Python is disabled by AO_ALLOW_PYTHON=0; action: unset AO_DAEMON_BACKEND or unset AO_ALLOW_PYTHON to use Python",
    );
  // Without Python, unreadable assets refuse each call until they are repaired.
  const ts = envBackend(env) === "ts" && (noPython || tsAssets(env, ".") !== undefined);
  return { backend: ts ? "ts" : "python", pins: ts };
}
