import { statSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";

import { record } from "./contracts.ts";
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

function tsAssets(env: Env, cwd: string): { assets: unknown } | undefined {
  const path = knownAssetsPath(env);
  if (path === undefined) return undefined;
  try {
    const loaded = load(resolve(cwd, path));
    if ("error" in loaded) return undefined;
    const { engine, error } = runtimeSettings(loaded.assets, env, options);
    return error === null && engine === "ts" ? loaded : undefined;
  } catch {
    return undefined;
  }
}

function routed(command: string, env: Env, cwd: string): boolean {
  const loaded = tsAssets(env, cwd);
  if (loaded === undefined) return false;
  const host = { env, nativeAvailable: false, nodeAvailable: true };
  return routeCommand(command, { ...options, ...host, assets: loaded.assets }).runtime === "node";
}

/** Whether TypeScript may try this call. A step's own `--assets` can add a pin, never undo one. */
export function permits(command: string, argv: readonly string[], env: Env, cwd = "."): boolean {
  // Isolated Python ignores PYTHON_COLORS and honors NO_COLOR before FORCE_COLOR, even in usage.
  if ((env.FORCE_COLOR ?? "") !== "" && (env.NO_COLOR ?? "") === "") return false;
  if (envBackend(env) !== "ts" || encodingProblem(argv, env) !== undefined) return false;
  if (!routed(command, env, cwd)) return false;
  for (const [i, arg] of argv.entries()) {
    if (arg === "--") break;
    if (arg !== "--assets" && !arg.startsWith("--assets=")) continue;
    const path = arg === "--assets" ? argv[i + 1] : arg.slice("--assets=".length);
    if (path === undefined || path === "") return false;
    if (!routed(command, { ...env, AGENT_ORCHESTRATION_ASSETS: path }, cwd)) return false;
  }
  return true;
}

export function permitsRequest(request: unknown, env: Env, cwd?: string): boolean {
  if (Array.isArray(request)) return request.every((item) => permitsRequest(item, env, cwd));
  if (!record(request) || (request.method !== "query" && request.method !== "mutate")) return false;
  if (!record(request.params)) return false;
  const { command, argv = [] } = request.params;
  if (typeof command !== "string" || !Array.isArray(argv)) return false;
  if (!argv.every((arg: unknown): arg is string => typeof arg === "string")) return false;
  return permits(command, argv, env, cwd);
}

/** `permitsRequest` for a daemon line, `<context>\t<request>`, in its caller's environment. */
export function permitsLine(line: string, request: unknown): boolean {
  const context: unknown = JSON.parse(line.slice(0, line.indexOf("\t")));
  const { env, cwd } = record(context) ? context : {};
  return permitsRequest(
    request,
    record(env) ? (env as Env) : process.env,
    typeof cwd === "string" ? cwd : undefined,
  );
}

/**
 * An exact `AO_DAEMON_BACKEND=ts` wins and ignores the pins, as before it was the default. A
 * default daemon checks each call's pins. Durable mode runs Python only, so it starts as Python.
 */
export function daemonBackend(env: Env, durable: boolean): { backend: Backend; pins: boolean } {
  if (env.AO_DAEMON_BACKEND === "ts") return { backend: "ts", pins: false };
  const ts = !durable && envBackend(env) === "ts" && tsAssets(env, ".") !== undefined;
  return { backend: ts ? "ts" : "python", pins: ts };
}
