import { spawnSync } from "node:child_process";
import process from "node:process";

import { signalGroup } from "../lifecycle-supervisor.ts";
export const MAX_DISCOVERY_BYTES = 1024 * 1024;
type Options = { env: NodeJS.ProcessEnv; cwd?: string; input?: string };
type Result = string | undefined;
/**
 * `file` and `args` run with no shell, in their own process group, which is killed afterwards.
 * `maxBytes` caps stdout plus stderr; past it `errorCode` is `ENOBUFS`, past `timeoutMs` `ETIMEDOUT`.
 */
export function runBounded(
  file: string,
  args: readonly string[],
  opts: Options & { timeoutMs: number; maxBytes: number },
): {
  status: number | null;
  signal: string | null;
  errorCode: string | undefined;
  stdout: string;
} {
  const wrapper =
    "getpgrp() == $$ || POSIX::setpgid(0, 0) or exit 126; exec { $ARGV[0] } @ARGV; exit 127";
  const result = spawnSync("/usr/bin/perl", ["-MPOSIX", "-e", wrapper, "--", file, ...args], {
    // "." inherits like Node's default; the native build throws on an explicit `undefined` cwd.
    cwd: opts.cwd ?? ".",
    env: opts.env,
    input: opts.input,
    encoding: "utf8" as const,
    shell: false,
    stdio: "pipe",
    timeout: opts.timeoutMs,
    maxBuffer: opts.maxBytes,
    killSignal: "SIGKILL" as const,
  });
  if (result.pid > 0) signalGroup(result.pid, "SIGKILL");
  const errorCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
  return { status: result.status, signal: result.signal, errorCode, stdout: result.stdout };
}
export function captureProcess(file: string, args: string[], opts: Options): Result {
  if (process.platform === "win32") return undefined;
  const run = runBounded(file, args, {
    ...opts,
    timeoutMs: opts.input !== undefined ? 3_000 : 2_000,
    maxBytes: MAX_DISCOVERY_BYTES,
  });
  return run.errorCode === undefined && run.status === 0 ? run.stdout : undefined;
}
