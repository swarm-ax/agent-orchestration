import { resolve } from "node:path";
import process from "node:process";

import { standaloneHelpText } from "../src/commands/shared/standalone-help.ts";
import { lossy } from "../src/rpc-wire.ts";
import { PORTED_COMMANDS } from "../src/slice-router/router.ts";
import { testCliEntry } from "./test-cli-entry.ts";

export interface CliCall {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly input?: string;
  readonly entry?: string;
}

export const CLI_ENTRY = testCliEntry();

const ported = new Set<string>(PORTED_COMMANDS);
const planContext = new Set(["capsule", "compact", "lookup", "ready", "sync"]);
const stdinPaths = ["/dev/stdin", "/dev/fd/", "/proc/self/"];
export const killedFor = (env: NodeJS.ProcessEnv): boolean =>
  [env, process.env].some(
    (from) => from.TEST_CLI_SUBPROCESS === "1" || from.AO_CLI_SUBPROCESS === "1",
  );
export const readsStdin = (value: string): boolean =>
  value === "-" || value.endsWith("=-") || stdinPaths.some((path) => value.includes(path));

function portedForm(args: readonly string[]): boolean {
  const [command = "", first = ""] = args;
  if (!ported.has(command) || (command === "plan" && planContext.has(first))) return false;
  if (standaloneHelpText(args) !== undefined) return false;
  return args.length !== 2 || (first !== "-h" && first !== "--help");
}

export function runsInProcess(args: readonly string[], call: CliCall = {}): boolean {
  const env = call.env ?? process.env;
  if (killedFor(env) || process.platform === "win32" || call.input !== undefined) return false;
  if (call.entry !== undefined && resolve(call.entry) !== testCliEntry()) return false;
  if (!portedForm(args)) return false;
  if (env.AO_INTERNAL_STREAM !== undefined) return false;
  if (env.NODE_OPTIONS !== undefined && env.NODE_OPTIONS !== process.env.NODE_OPTIONS) return false;
  const values = Object.entries(env).flatMap(([key, value]) => [key, value ?? ""]);
  return !args.some(lossy) && !values.some(lossy) && ![...args, ...values].some(readsStdin);
}
