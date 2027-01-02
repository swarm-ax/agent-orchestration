// Turns a finished `spawnSync` into the engine's `ExecOutcome` (shared by the byte-exact and the
// text-only git runners).
import type { SpawnSyncReturns } from "node:child_process";
import { constants } from "node:os";

import type { ExecOutcome } from "./git-exec.ts";

export function spawnOutcome(result: SpawnSyncReturns<Buffer>): ExecOutcome {
  if (result.error) {
    const code = "code" in result.error ? result.error.code : undefined;
    if (code === "ETIMEDOUT") return { kind: "timeout" };
    if (!(code === "EPIPE" && typeof result.status === "number"))
      return { kind: "error", message: result.error.message };
  }
  const signal = result.signal === null ? 0 : constants.signals[result.signal];
  return {
    kind: "exit",
    status: result.status ?? -signal,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}
