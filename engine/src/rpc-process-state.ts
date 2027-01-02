import fs from "node:fs";

import { resetWrite } from "./slice-router/wrote.ts";
import { setRpcNoStdin, resetStdinHandover } from "./stdin-handover.ts";

export { setReadOnlyQuery } from "./regular-file.ts";
export { vetoesPython } from "./env-backend.ts";
export {
  effectCount,
  resetWrite,
  runInBatch,
  withKeyedArgv,
  withSyncMode,
  writeGuard,
} from "./slice-router/wrote.ts";

export function directory(cwd: unknown): string | undefined {
  if (cwd === undefined || cwd === null) return workerDirectory();
  if (typeof cwd !== "string" || !cwd || !cwd.isWellFormed()) return undefined;
  try {
    fs.accessSync(cwd, fs.constants.X_OK);
    if (fs.statSync(cwd).isDirectory()) return fs.realpathSync.native(cwd);
  } catch {
    return undefined;
  }
  return undefined;
}

type Caller = { cwd: string; env: NodeJS.ProcessEnv; mask?: number };
const startupLocale = process.env.LC_CTYPE;
function replace(env: NodeJS.ProcessEnv) {
  for (const key of Object.keys(process.env))
    if (!Object.hasOwn(env, key) || env[key] === undefined) delete process.env[key];
  for (const [key, value] of Object.entries(env))
    if (value !== undefined && process.env[key] !== value) process.env[key] = value;
}

// A reply is synchronous. No other request may run between installation and restoration.
export function withCallerProcessState(
  caller: Caller,
  fn: (valid: boolean) => string | undefined,
): string | undefined {
  const cwd = workerDirectory();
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

function workerDirectory(): string {
  try {
    return process.cwd();
  } catch {
    process.chdir("/");
    return "/";
  }
}
