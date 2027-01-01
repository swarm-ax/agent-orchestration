// Text-only `Exec` for callers that send git no input (`rev-parse`, `log`): the same spawn as
// git-node.ts without the byte buffer scriptc cannot lower, so the native binary can carry it.
// Input is refused rather than altered; use git-node.ts when git must receive exact bytes.
import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";

import type { Exec } from "./git-exec.ts";
import { spawnOutcome } from "./git-outcome.ts";

const gitPaths = new Map<string, number>();
export const spawnTextExec: Exec = (request) => {
  if (request.input.length > 0) return { kind: "error", message: "this runner sends no input" };
  return spawnUtf8Exec(request);
};

export const spawnUtf8Exec: Exec = (request) => {
  try {
    const spawn = (file: string) =>
      spawnSync(file, request.args, {
        cwd: request.cwd,
        input: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(request.input),
        env: request.env,
        // Zero disables the timeout; scriptc's native spawn cannot take undefined here.
        timeout: request.timeoutMs ?? 0,
        killSignal: "SIGKILL",
        maxBuffer: Number.POSITIVE_INFINITY,
        stdio: "pipe",
        shell: false,
      });
    if (request.file !== "git" || process.platform === "win32")
      return spawnOutcome(spawn(request.file));
    const dirs = (request.env.PATH ?? "/usr/bin:/bin").split(":");
    const cwd = request.cwd.startsWith("/") ? request.cwd : `${process.cwd()}/${request.cwd}`;
    const key = JSON.stringify([dirs, dirs.some((dir) => !dir.startsWith("/")) ? cwd : ""]);
    const run = (cached: number | undefined): ReturnType<Exec> => {
      let denied = false;
      for (let i = cached ?? 0, dir = dirs[i]; dir !== undefined; dir = dirs[++i]) {
        const file = dir.startsWith("/") ? `${dir}/git` : `${cwd}/${dir}/git`;
        let code: string | undefined;
        try {
          if (i !== cached) {
            if (!statSync(file).isFile()) {
              denied = true;
              continue;
            }
            accessSync(file, constants.X_OK);
          }
          const result = spawn(file);
          code = (result.error as NodeJS.ErrnoException | undefined)?.code;
          if (!result.error || code === "ETIMEDOUT") {
            gitPaths.set(key, i);
            return spawnOutcome(result);
          }
        } catch (error) {
          code = (error as NodeJS.ErrnoException).code;
          if (code === undefined) throw error;
        }
        if (code === "EACCES") denied = true;
        else if (code !== "ENOENT" && code !== "ENOTDIR")
          return { kind: "error", message: `spawnSync git ${code}` };
      }
      return { kind: "error", message: denied ? "spawnSync git EACCES" : "spawnSync git ENOENT" };
    };
    return run(gitPaths.get(key));
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
};
