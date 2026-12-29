import { resolve } from "node:path";

import { resetWrite } from "./slice-router/wrote.ts";
import { setRpcNoStdin, resetStdinHandover } from "./stdin-handover.ts";

export { resetWrite, writeGuard } from "./slice-router/wrote.ts";

type Caller = { cwd: string; env: NodeJS.ProcessEnv; mask?: number };
const startupLocale = process.env.LC_CTYPE;
function replace(env: NodeJS.ProcessEnv) {
  for (const key of Object.keys(process.env)) if (!Object.hasOwn(env, key)) delete process.env[key];
  for (const [key, value] of Object.entries(env))
    if (value !== undefined && process.env[key] !== value) process.env[key] = value;
}

// Reject device arguments before any router, parser or handler can open the frame channel.
function stdinDevice(arg: string): boolean {
  const path = arg.startsWith("--") && arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : arg;
  const name = resolve(path.startsWith("@") ? path.slice(1) : path);
  return name === "/dev/stdin" || name === "/proc/self/fd/0" || name === "/dev/fd/0";
}

export function validArgs(value: unknown, env: NodeJS.ProcessEnv): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((arg: unknown) => typeof arg === "string" && !stdinDevice(arg)) &&
    !stdinDevice(env.AGENT_ORCHESTRATION_ASSETS ?? "")
  );
}

// A reply is synchronous. No other request may run between installation and restoration.
export function withCallerProcessState(
  caller: Caller,
  fn: (valid: boolean) => string | undefined,
): string | undefined {
  const cwd = process.cwd();
  const previous = caller.env === process.env ? undefined : { ...process.env };
  const code = process.exitCode;
  let mask: number | undefined;
  let moved = false;
  const prior = setRpcNoStdin(true);
  try {
    if (cwd !== caller.cwd) {
      try {
        process.chdir(caller.cwd);
        moved = true;
      } catch {
        return fn(false);
      }
    }
    if (previous) {
      replace(caller.env);
      if (process.env.LC_CTYPE === undefined && startupLocale !== undefined)
        process.env.LC_CTYPE = startupLocale;
    }
    if (caller.mask !== undefined) mask = process.umask(caller.mask);
    return fn(true);
  } finally {
    resetWrite();
    resetStdinHandover();
    setRpcNoStdin(prior);
    process.exitCode = code;
    if (mask !== undefined) process.umask(mask);
    if (previous) replace(previous);
    if (moved) {
      try {
        process.chdir(cwd);
      } catch {
        process.chdir("/");
      }
    }
  }
}
