import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import * as source from "./in-process-bundle-entry.ts";
import { hostCwd, hostEnv } from "./in-process-isolation.ts";
import { testCliEntry, UNBUNDLED_CLI_ENTRY } from "./test-cli-entry.ts";

export type Runtime = typeof source;

export interface CliCall {
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly input?: string | undefined;
  readonly entry?: string | undefined;
  readonly timeout?: number | undefined;
}

export const CLI_ENTRY = testCliEntry();

const planContext = new Set(["capsule", "compact", "lookup", "ready", "sync"]);
const stdinPaths = ["/dev/stdin", "/dev/fd/", "/proc/self/"];

export const killedFor = (env: NodeJS.ProcessEnv): boolean =>
  [env, hostEnv()].some(
    (from) => from.TEST_CLI_SUBPROCESS === "1" || from.AO_CLI_SUBPROCESS === "1",
  );
export const readsStdin = (value: string): boolean =>
  value === "-" || value.endsWith("=-") || stdinPaths.some((path) => value.includes(path));

const anchored = (value: string | undefined): string | undefined =>
  value === undefined || value === "" ? value : resolve(hostCwd(), value);

export function targetEntry(call: CliCall): string {
  if (call.entry !== undefined) return resolve(hostCwd(), call.cwd ?? ".", call.entry);
  const named = [call.env, hostEnv()].find(
    (env) => env?.AO_TEST_CLI_ENTRY !== undefined || env?.TEST_CLI_ENTRY !== undefined,
  );
  return testCliEntry({
    AO_TEST_CLI_ENTRY: anchored(named?.AO_TEST_CLI_ENTRY),
    TEST_CLI_ENTRY: anchored(named?.TEST_CLI_ENTRY),
  });
}

export function runtimeFor(entry: string): (() => Promise<Runtime>) | undefined {
  if (entry === UNBUNDLED_CLI_ENTRY) return () => Promise.resolve(source);
  const sibling = join(dirname(entry), "in-process.mjs");
  if (basename(entry) !== "cli.mjs" || !existsSync(sibling)) return undefined;
  return async () => (await import(pathToFileURL(realpathSync(sibling)).href)) as Runtime;
}

export function portedForm(runtime: Runtime, args: readonly string[]): boolean {
  const [command = "", first = ""] = args;
  const ported: readonly string[] = runtime.PORTED_COMMANDS;
  if (!ported.includes(command) || (command === "plan" && planContext.has(first))) return false;
  if (args.some((value) => runtime.lossy(value))) return false;
  if (runtime.standaloneHelpText(args) !== undefined) return false;
  return args.length !== 2 || (first !== "-h" && first !== "--help");
}

function reproducible(env: NodeJS.ProcessEnv, args: readonly string[]): boolean {
  if (env.AO_INTERNAL_STREAM !== undefined) return false;
  if (env.NODE_OPTIONS !== undefined && env.NODE_OPTIONS !== hostEnv().NODE_OPTIONS) return false;
  const values = Object.entries(env).flatMap(([key, value]) => [key, value ?? ""]);
  return !values.some((value) => source.lossy(value)) && ![...args, ...values].some(readsStdin);
}

const MAX_TIMER_MS = 2 ** 31 - 1;

const validTimeout = (timeout: number | undefined): boolean =>
  timeout === undefined ||
  (Number.isSafeInteger(timeout) && timeout >= 0 && timeout <= MAX_TIMER_MS);

export function runsInProcess(args: readonly string[], call: CliCall = {}): boolean {
  const env = call.env === undefined || call.env === process.env ? hostEnv() : call.env;
  if (killedFor(env) || process.platform === "win32" || call.input !== undefined) return false;
  if (!validTimeout(call.timeout) || runtimeFor(targetEntry(call)) === undefined) return false;
  return portedForm(source, args) && reproducible(env, args);
}
