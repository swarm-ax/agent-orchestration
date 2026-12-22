import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";

import { tryLockDb } from "../commands/shared/lock-db.ts";
import { defaultCacheDir } from "../lifecycle-install-command.ts";
import { messageOf } from "./files.ts";
import { collectGarbage, type GcReport } from "./gc.ts";
import { install, type InstallOptions } from "./install.ts";
import { readPins } from "./pin.ts";

const INSTALL_USAGE =
  "usage: orch install --manifest <file> [--cache-dir <dir>] [--offline] [--require-native]";
const GC_USAGE = "usage: orch gc [--cache-dir <dir>] [--dry-run]";
/** Conditions of the host, not faults of the release: Node serves the calls and the exit code is 0. */
const HOST_REASONS = ["blocked", "lock_busy", "offline", "sandbox", "unsupported"];

const print = (value: object): void => console.log(JSON.stringify(value));

function failed(message: string, code: number): number {
  console.error(message);
  return code;
}

function cacheEnv(dir: string | undefined, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (dir === "") throw new Error("--cache-dir is empty");
  return dir === undefined ? env : { ...env, AO_BIN_CACHE_DIR: resolve(dir) };
}

function readManifest(path: string): unknown {
  if (!statSync(path).isFile()) throw new Error("not a regular file");
  const text = readFileSync(path, "utf8");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("not valid JSON");
  }
}

export async function runInstall(args: string[], options: InstallOptions = {}): Promise<number> {
  let values;
  let env = options.env ?? process.env;
  try {
    const string = { type: "string" } as const;
    const boolean = { type: "boolean" } as const;
    const flags = { manifest: string, "cache-dir": string, offline: boolean };
    ({ values } = parseArgs({ args, options: { ...flags, "require-native": boolean } }));
    env = cacheEnv(values["cache-dir"], env);
  } catch (error) {
    return failed(`${messageOf(error)}\n${INSTALL_USAGE}`, 2);
  }
  const path = values.manifest ?? "";
  if (path === "") return failed(INSTALL_USAGE, 2);
  if (values.offline === true) env = { ...env, AO_OFFLINE: "1" };
  const pinPath = join(dirname(path), "engine.txt");
  let reading = path;
  let manifest: unknown;
  let pins: string | undefined;
  try {
    manifest = readManifest(path);
    reading = pinPath;
    pins = readPins(pinPath);
  } catch (error) {
    const action = "action: pass the manifest of an engine release and its engine.txt";
    return failed(`orch install: cannot read ${reading}: ${messageOf(error)}; ${action}`, 1);
  }
  const result = await install(manifest, { ...options, env, pins });
  print(result);
  if (result.status !== "fallback") return 0;
  const required = values["require-native"] === true || env.AO_NATIVE === "require";
  const note = required ? "the native engine is required" : `engine: ${result.engine}`;
  const text = `orch install: ${result.reason}: ${result.detail}; ${note}; action: ${result.action}`;
  return failed(text, required || !HOST_REASONS.includes(result.reason) ? 1 : 0);
}

function collect(cache: string, dryRun: boolean): GcReport | undefined {
  if (!existsSync(cache)) return { removed: [], kept: [], ignored: [] };
  const lock = tryLockDb(join(cache, "install.lock.sqlite"));
  try {
    return lock && collectGarbage(cache, Date.now(), dryRun);
  } finally {
    lock?.release();
  }
}

export function runGc(args: string[], env: NodeJS.ProcessEnv = process.env): number {
  let cache: string;
  let dryRun: boolean;
  try {
    const options = { "cache-dir": { type: "string" }, "dry-run": { type: "boolean" } } as const;
    const { values } = parseArgs({ args, options });
    cache = defaultCacheDir(cacheEnv(values["cache-dir"], env));
    dryRun = values["dry-run"] === true;
  } catch (error) {
    return failed(`${messageOf(error)}\n${GC_USAGE}`, 2);
  }
  try {
    const report = collect(cache, dryRun);
    print(
      report ? { status: dryRun ? "dry_run" : "collected", ...report } : { status: "lock_busy" },
    );
    if (report) return 0;
    return failed(`orch gc: ${cache} is locked; action: rerun after the install or gc ends`, 1);
  } catch (error) {
    const action = `action: correct ${cache} or pass --cache-dir <dir>, then rerun orch gc`;
    return failed(`orch gc: ${messageOf(error)}; ${action}`, 1);
  }
}
