// Node adapter for `Exec`: spawnSync with an argv array, no shell, piped stdio and no output cap
// (Python subprocess pipes have none). A timeout kills git with SIGKILL, as Python does.
// Arguments spawnSync rejects (a fractional timeout, NUL bytes) become an error outcome.
import { spawnSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";
import { constants } from "node:os";

import type { Exec, ExecOutcome } from "./git-exec.ts";

export function spawnOutcome(result: SpawnSyncReturns<Buffer>): ExecOutcome {
  if (result.error) {
    const code = "code" in result.error ? result.error.code : undefined;
    return code === "ETIMEDOUT"
      ? { kind: "timeout" }
      : { kind: "error", message: result.error.message };
  }
  const signal = result.signal === null ? 0 : constants.signals[result.signal];
  return {
    kind: "exit",
    status: result.status ?? -signal,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

/**
 * A byte buffer has no native lowering, so input is passed on as text. Bytes that are not UTF-8
 * (which would change on the round trip) are refused instead of altered.
 */
function textInput(input: Uint8Array): string | undefined {
  if (input.length === 0) return undefined;
  return new TextDecoder("utf-8", { fatal: true }).decode(input);
}

export const spawnExec: Exec = (request) => {
  try {
    return spawnOutcome(
      spawnSync(request.file, request.args, {
        cwd: request.cwd,
        env: request.env,
        input: textInput(request.input),
        timeout: request.timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: Number.POSITIVE_INFINITY,
        stdio: "pipe",
        shell: false,
      }),
    );
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
};
