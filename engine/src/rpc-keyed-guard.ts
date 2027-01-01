import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";

import { record } from "./contracts.ts";

// #3565: retire with receipt admission AND ordered cleaning. Never a runtime override.
export const keyedGuard = { enabled: (): boolean => true };
export const rpcAdvice =
  "Keyed mutations require Python; action: check history first. If safe, use the normal CLI with Python enabled, the same --idempotency-key, arguments, working directory and store";
export const pipeAdvice =
  "error: keyed pipe steps require Python\naction: check whether the step's effect is already recorded before doing anything by hand. Do not reuse the pipe key on the CLI";

export function guardedArgs(argv: unknown): boolean {
  return (
    keyedGuard.enabled() &&
    Array.isArray(argv) &&
    argv.some(
      (arg: unknown) => typeof arg === "string" && arg.split("=")[0] === "--idempotency-key",
    )
  );
}

function guardedCall(value: unknown): boolean {
  return (
    record(value) &&
    value.method === "mutate" &&
    record(value.params) &&
    guardedArgs(value.params.argv)
  );
}

export function guardedRequest(value: unknown): boolean {
  return Array.isArray(value) ? value.some(guardedCall) : guardedCall(value);
}

export function pythonBlocked(env: NodeJS.ProcessEnv): boolean {
  if (env.AO_ALLOW_PYTHON === "0") return true;
  if (env.PATH === undefined || process.platform === "win32") return false;
  return !env.PATH.split(delimiter).some((dir) => {
    try {
      const path = join(dir, "python3");
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  });
}

export function vetoedRequest(line: string, request: unknown): boolean {
  return guardedRequest(request) && vetoedFrame(line);
}

export function vetoedFrame(line: string): boolean {
  const context: unknown = JSON.parse(line.slice(0, line.indexOf("\t")));
  const env = record(context) && record(context.env) ? context.env : process.env;
  return process.env.AO_ALLOW_PYTHON === "0" || env.AO_ALLOW_PYTHON === "0";
}

export function guardedInput(input: Buffer): boolean {
  try {
    return guardedRequest(JSON.parse(input.toString("utf8")));
  } catch {
    return false;
  }
}
