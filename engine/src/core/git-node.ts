// Byte-exact Node adapter for `Exec` (the exact bytes of a path reach git; scriptc cannot lower this
// one, see git-text.ts): spawnSync with an argv array, no shell, piped stdio and no output cap
// (Python subprocess pipes have none). A timeout kills git with SIGKILL, as Python does.
// Arguments spawnSync rejects (a fractional timeout, NUL bytes) become an error outcome.
import { spawnSync } from "node:child_process";

import type { Exec } from "./git-exec.ts";
import { spawnOutcome } from "./git-outcome.ts";

export const spawnExec: Exec = (request) => {
  try {
    return spawnOutcome(
      spawnSync(request.file, request.args, {
        cwd: request.cwd,
        env: request.env,
        input: request.input,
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
