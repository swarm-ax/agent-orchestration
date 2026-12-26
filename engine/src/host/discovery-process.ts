import { spawnSync } from "node:child_process";
import process from "node:process";

import { signalGroup } from "../lifecycle-supervisor.ts";
export const MAX_DISCOVERY_BYTES = 1024 * 1024;
type Options = { env: NodeJS.ProcessEnv; cwd?: string; input?: string };
type Result = string | undefined;
export function captureProcess(file: string, args: string[], opts: Options): Result {
  if (process.platform === "win32") return undefined;
  const hook = opts.input !== undefined;
  const wrapper =
    "getpgrp() == $$ || POSIX::setpgid(0, 0) or exit 126; exec { $ARGV[0] } @ARGV; exit 127";
  const result = spawnSync("/usr/bin/perl", ["-MPOSIX", "-e", wrapper, "--", file, ...args], {
    cwd: opts.cwd,
    env: opts.env,
    input: opts.input,
    encoding: "utf8" as const,
    shell: false,
    stdio: "pipe",
    timeout: hook ? 3_000 : 2_000,
    maxBuffer: MAX_DISCOVERY_BYTES,
    killSignal: "SIGKILL" as const,
  });
  if (result.pid > 0) signalGroup(result.pid, "SIGKILL");
  return result.error === undefined && result.status === 0 ? result.stdout : undefined;
}
