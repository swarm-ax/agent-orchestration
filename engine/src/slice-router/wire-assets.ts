import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";

import { inspectProbeArgv } from "../commands/assets/probe-argv.ts";
import { canonicalHelp } from "../commands/shared/canonical-help.ts";
import { mayColourUsage } from "../commands/shared/help.ts";
import { splitSelectPrefix } from "../commands/shared/py-argparse.ts";
import {
  ASSETS_ENV,
  assetsPath,
  loadAssets,
  type ReadBytes,
  type YamlValue,
} from "../core/entry.ts";
import { pythonOutputIsUtf8 } from "../host/text.ts";
import { lossy, lossyEnvironment } from "../rpc-wire.ts";
import {
  NODE_SLICES,
  runtimeSettings,
  type Env,
  type RouteContext,
  type RuntimeOptions,
  type RuntimeSettings,
} from "./router.ts";
import type { WireOptions } from "./wire.ts";

export type { ReadBytes } from "../core/entry.ts";
export { usageBeforeConfig } from "../commands/shared/usage-order.ts";

/** Probe syntax and fallback decisions precede runtime policy and discovery reads. */
export function probeArgvBeforeConfig(
  command: string | undefined,
  argv: readonly string[],
  env: Env,
): ReturnType<typeof inspectProbeArgv> | undefined {
  if (command !== "probe" || env.AO_ENGINE === "python" || encodingProblem(argv, env) !== undefined)
    return undefined;
  return inspectProbeArgv(argv);
}

export const probeDiagnosticsNeedPython = (env: Env): boolean =>
  mayColourUsage(env) && (env.NO_COLOR ?? "") === "";

/** Like the standalone help texts, this consults no settings or host state. */
export const helpWithoutPython = (argv: readonly string[]): string | undefined =>
  canonicalHelp(argv[0] ?? "", argv.slice(1));

export function readFile(path: string): Uint8Array | undefined {
  let fd = -1;
  try {
    // Only a regular file is read here: a pipe or device (`/dev/stdin`, a FIFO) is the bridge's to
    // consume. The descriptor is checked again after a non-blocking open, in case the path changed.
    // The path is checked first and never opened when it is not a regular file: opening a FIFO, even
    // without blocking, would release a waiting writer before the bridge could read it.
    if (!statSync(path).isFile()) throw new Error("the assets path is not a regular file");
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error("the assets path is not a regular file");
    const bytes = Buffer.alloc(info.size);
    let size = 0;
    for (let got = 1; got > 0 && size < bytes.length; size += got)
      got = readSync(fd, bytes, size, bytes.length - size, size);
    return bytes.subarray(0, size);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  } finally {
    if (fd !== -1) closeSync(fd);
  }
}

export function knownAssetsPath(env: Env): string | undefined {
  const home = env.HOME ?? "";
  return home === "" && (env[ASSETS_ENV] ?? "") === "" ? undefined : assetsPath(env, home);
}

export function wireAssets(
  path: string | undefined,
  read: ReadBytes,
): { assets: unknown } | { error: string } {
  if (path === undefined) return { assets: {} };
  try {
    const loaded = loadAssets(path, read);
    return loaded.ok ? { assets: plain(loaded.assets) } : { error: loaded.message };
  } catch {
    return { error: `${path}: could not parse assets YAML` };
  }
}

export function encodingProblem(argv: readonly string[], env: Env): string | undefined {
  if (argv.some(lossy) || lossyEnvironment()) return "argv or environment is not UTF-8";
  return pythonOutputIsUtf8(env) ? undefined : "Python output is not UTF-8";
}

/** The router reads plain objects; YAML mappings are Maps (own keys such as `__proto__` survive). */
function plain(value: YamlValue): unknown {
  if (value instanceof Map) {
    const entries: [string, unknown][] = [];
    value.forEach((item, key) => entries.push([key, plain(item)]));
    return Object.fromEntries(entries);
  }
  return Array.isArray(value) ? value.map(plain) : value;
}

/** The assets and engine when the settings opt in to the TypeScript engine; else the bridge. */
export function optedIn(
  argv: readonly string[],
  env: Env,
  read: ReadBytes,
  options: RuntimeOptions,
): { assets: unknown; engine: RuntimeSettings["engine"]; released: boolean } | undefined {
  if (env.AO_ENGINE === "python") return undefined;
  const path = knownAssetsPath(env);
  if (path === undefined || encodingProblem(argv, env) !== undefined) return undefined;
  const loaded = wireAssets(path, read);
  if ("error" in loaded) return undefined;
  const settings = runtimeSettings(loaded.assets, env, options);
  if (settings.error !== null || settings.engine === "python") return undefined;
  const released =
    env._AO_RELEASED === "1" &&
    runtimeSettings(loaded.assets, { ...env, _AO_RELEASED: undefined }, options).engine ===
      "python";
  return { assets: loaded.assets, engine: settings.engine, released };
}

export function routeContext(
  assets: unknown,
  env: Env,
  options: WireOptions,
  probeBridge?: RouteContext["probeBridge"],
): RouteContext {
  const { defaultEngine, allowPython, lastPython, selectCapture } = options;
  return {
    assets,
    env,
    ...(probeBridge === undefined ? {} : { probeBridge }),
    ...(defaultEngine === undefined ? {} : { defaultEngine }),
    ...(allowPython === undefined ? {} : { allowPython }),
    ...(lastPython === undefined ? {} : { lastPython }),
    ...(selectCapture === undefined ? {} : { selectCapture }),
    nativeAvailable: options.native,
    nodeAvailable: options.node,
    nodeSlices: options.nodeSlices ?? NODE_SLICES,
  };
}

const mayHoldShortRef = (argv: readonly string[]): boolean =>
  !argv.includes("--help") &&
  !argv.includes("-h") &&
  argv.some((token) => token.startsWith("--ref")) &&
  argv.some((token) => token.startsWith("--im"));

/** Evaluates the #3391 short-ref hold for a prefixed `select` call, or `undefined` to continue routing. */
export async function prefixedSelectHold(
  original: readonly string[],
  env: Env,
  options: WireOptions,
  base: Env,
): Promise<
  | { status: "handled"; exitCode: number; stdout: string; stderr: string }
  | { status: "defer"; argv: readonly string[]; reason: string }
  | { status: "error"; message: string }
  | undefined
> {
  if (options.prefixedSelect === undefined) return undefined;
  const bridged = options.selectCapture?.bridged === true;
  const split = splitSelectPrefix(original);
  if (
    split === undefined ||
    (!bridged && split.prefix.length === 0) ||
    !mayHoldShortRef(split.subArgv)
  )
    return undefined;
  const cwd = options.cwd ?? process.cwd();
  const read = options.read ?? readFile;
  let assets: unknown;
  let fallbackAssets: string | undefined;
  if (options.allowPython === false) {
    const path = knownAssetsPath(env);
    const loaded = wireAssets(path, read);
    if ("error" in loaded) return { status: "error", message: loaded.error };
    assets = loaded.assets;
    fallbackAssets = path === undefined ? `${process.execPath}/assets.yaml` : undefined;
  } else if (bridged) {
    const loaded = wireAssets(knownAssetsPath(env), read);
    assets = "error" in loaded ? {} : loaded.assets;
  } else {
    const loaded = optedIn(original, base, read, options);
    if (loaded === undefined) return undefined;
    assets = loaded.assets;
  }
  const route = routeContext(
    assets,
    env,
    bridged ? { ...options, defaultEngine: options.defaultEngine ?? "ts" } : options,
  );
  const result = await options.prefixedSelect({
    original,
    prefix: split.prefix,
    argv: split.subArgv,
    ctx: { route, cwd, ...(fallbackAssets === undefined ? {} : { assetsPath: fallbackAssets }) },
    env: base,
    read: options.read,
    allowPython: options.allowPython !== false,
  });
  if (result === undefined) return undefined;
  return result.status === "defer"
    ? { status: "defer", argv: ["select", ...split.subArgv], reason: result.reason }
    : result;
}
