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

let last: { key: string; loaded: { assets: unknown } } | undefined;
/** Keep the last valid file until it changes; never cache read or parse errors. */
function load(path: string): ReturnType<typeof wireAssets> {
  try {
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) return wireAssets(path, readFile);
    if (!stat.isFile() || stat.size > 1_048_576n) return { error: `${path}: not a regular file` };
    const key = `${path}\0${stat.dev}\0${stat.ino}\0${stat.size}\0${stat.mtimeNs}\0${stat.ctimeNs}`;
    if (last?.key === key) return last.loaded;
    const loaded = wireAssets(path, readFile);
    if (!("error" in loaded)) last = { key, loaded };
    return loaded;
  } catch {
    return { error: `${path}: could not read assets file` };
  }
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
const PYTHON_MISSING =
  "Python unavailable for deferred RPC; action: install python3 and restart the daemon";

export type CallerDurability = {
  durable?: "on" | "off" | "error" | undefined;
  durableError?: string | undefined;
  assets?: string | undefined;
};

function durabilityError(reason: string): string {
  const fix = reason.includes("preferences.daemon.durability")
    ? "set preferences.daemon.durability to off or on and retry"
    : "restore read access and valid YAML in assets.yaml and retry";
  return `Cannot verify durability (${reason}); action: ${fix}`;
}

export type CallPlan = {
  error: string | undefined;
  shared: boolean;
  python: boolean;
  noPython: string | undefined;
  durable: boolean;
};

function liveDurability(path: string): "on" | "off" | { error: string } {
  const loaded = load(path);
  if ("error" in loaded) return loaded;
  const prefs = record(loaded.assets) ? loaded.assets.preferences : undefined;
  const daemon = record(prefs) ? prefs.daemon : undefined;
  if (!record(daemon) || !("durability" in daemon)) return "off";
  const value = daemon.durability;
  return value === "on" || value === "off"
    ? value
    : { error: `${path}: invalid preferences.daemon.durability` };
}

function resolveDurability(
  env: Env,
  cwd: string,
  hasEnv: boolean,
  daemonDurable: boolean,
  callerDurability?: CallerDurability,
): { durable: boolean; error: string | undefined } {
  const reqDurable = callerDurability?.durable;
  if (reqDurable === "error")
    return {
      durable: daemonDurable,
      error: durabilityError(callerDurability?.durableError ?? "caller could not read durability"),
    };
  const given = callerDurability?.assets;
  const raw = given !== undefined && given !== "" ? given : knownAssetsPath(env);
  const live =
    raw === undefined ? "off" : liveDurability(resolve(hasEnv ? cwd : process.cwd(), raw));
  if (typeof live === "object")
    return { durable: daemonDurable, error: durabilityError(live.error) };
  return { durable: daemonDurable || reqDurable === "on" || live === "on", error: undefined };
}

/** Plan a daemon line, `<context>\t<request>`, in its caller's environment. */
export function planLine(
  line: string,
  request: unknown,
  daemon: { backend: Backend; pins: boolean; durable: boolean },
  callerDurability?: CallerDurability,
): CallPlan {
  const context: unknown = JSON.parse(line.slice(0, line.indexOf("\t")));
  const caller = record(context) ? context : {};
  const hasEnv = record(caller.env);
  const env = hasEnv ? (caller.env as Env) : process.env;
  const cwd = typeof caller.cwd === "string" ? caller.cwd : ".";
  const items: unknown[] = Array.isArray(request) ? request : [request];
  const noPython = env.AO_ALLOW_PYTHON === "0" ? NO_PYTHON : undefined;
  const ts = daemon.backend === "ts";
  let error = ts ? undefined : noPython;
  let durable = daemon.durable;
  if (items.some(keyed)) {
    const resolved = resolveDurability(env, cwd, hasEnv, daemon.durable, callerDurability);
    durable = resolved.durable;
    error ??= resolved.error;
  }
  if (error === undefined && (daemon.pins || !ts))
    for (const item of items) error ??= requestEngineError(item, env, cwd);
  const allowed = (item: unknown) =>
    requestCommand(item) === undefined ? noPython !== undefined : permitsRequest(item, env, cwd);
  const python = daemon.pins && !items.every(allowed);
  return {
    error,
    python,
    noPython,
    durable,
    shared: !python && (ts || durable === daemon.durable),
  };
}

/** Decide a whole batch across all lanes and notifications before running any item. */
export function planBatch(
  items: readonly unknown[],
  context: string,
  itemCwd: (item: unknown) => string | undefined,
  skip: (item: unknown) => boolean,
  daemon: { backend: Backend; pins: boolean; durable: boolean },
  callerDurability?: CallerDurability,
  canUsePython?: () => boolean,
): { error: string | undefined; noPython: string | undefined } {
  let noPython: string | undefined;
  let firstCwd: string | undefined;
  let saw = false;
  let mixed = false;
  for (const item of items) {
    if (skip(item)) {
      mixed = true;
      continue;
    }
    const cwd = itemCwd(item);
    if (saw && cwd !== firstCwd) mixed = true;
    else if (!saw) {
      firstCwd = cwd;
      saw = true;
    }
    const ctx =
      cwd === undefined
        ? context
        : context === "null"
          ? JSON.stringify({ cwd })
          : context.slice(0, -1) + ',"cwd":' + JSON.stringify(cwd) + "}";
    const plan = planLine(ctx + "\t", item, daemon, callerDurability);
    noPython ??= plan.noPython;
    if (plan.error !== undefined) return { error: plan.error, noPython };
    if (plan.python && plan.noPython !== undefined) return { error: plan.noPython, noPython };
    if (plan.python && canUsePython?.() === false) return { error: PYTHON_MISSING, noPython };
  }
  if (
    noPython !== undefined &&
    daemon.backend === "ts" &&
    mixed &&
    items.length > 1 &&
    items.some(keyed)
  )
    return { error: noPython, noPython };
  return { error: undefined, noPython };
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
