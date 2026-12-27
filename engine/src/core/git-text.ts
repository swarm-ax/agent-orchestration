// Text-only `Exec` for callers that send git no input (`rev-parse`, `log`): the same spawn as
// git-node.ts without the byte buffer scriptc cannot lower, so the native binary can carry it.
// Input is refused rather than altered; use git-node.ts when git must receive exact bytes.
import { spawnSync } from "node:child_process";

import type { Exec } from "./git-exec.ts";
import { spawnOutcome } from "./git-outcome.ts";

export const spawnTextExec: Exec = (request) => {
  if (request.input.length > 0) return { kind: "error", message: "this runner sends no input" };
  try {
    return spawnOutcome(
      spawnSync(request.file, request.args, {
        cwd: request.cwd,
        env: request.env,
        // Zero disables the timeout; scriptc's native spawn cannot take undefined here.
        timeout: request.timeoutMs ?? 0,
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
