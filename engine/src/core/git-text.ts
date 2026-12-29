// Text-only `Exec` for callers that send git no input (`rev-parse`, `log`): the same spawn as
// git-node.ts without the byte buffer scriptc cannot lower, so the native binary can carry it.
// Input is refused rather than altered; use git-node.ts when git must receive exact bytes.
import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";

import type { Exec } from "./git-exec.ts";
import { spawnOutcome } from "./git-outcome.ts";

export const spawnTextExec: Exec = (request) => {
  if (request.input.length > 0) return { kind: "error", message: "this runner sends no input" };
  return spawnUtf8Exec(request);
};

export const spawnUtf8Exec: Exec = (request) => {
  try {
    const input = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(request.input);
    const spawn = (file: string) =>
      spawnSync(file, request.args, {
        cwd: request.cwd,
        input,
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
    const run = (): ReturnType<Exec> => {
      let denied = false;
      for (const dir of dirs) {
        const file = dir === "" ? "./git" : `${dir}/git`;
        const candidate = dir.startsWith("/") ? file : `${cwd}/${file}`;
        let code: string | undefined;
        try {
          const info = statSync(candidate, { throwIfNoEntry: false });
          if (info === undefined) continue;
          if (!info.isFile()) {
            denied = true;
            continue;
          }
          accessSync(candidate, constants.X_OK);
        } catch (error) {
          code = (error as NodeJS.ErrnoException).code;
          if (code === undefined) throw error;
        }
        if (code === undefined) {
          const result = spawn(file);
          code = (result.error as NodeJS.ErrnoException | undefined)?.code;
          if (
            code === undefined ||
            code === "ETIMEDOUT" ||
            (code === "EPIPE" && typeof result.status === "number")
          )
            return spawnOutcome(result);
        }
        if (code === "EACCES") denied = true;
        else if (code !== "ENOENT" && code !== "ENOTDIR")
          return { kind: "error", message: `spawnSync git ${code}` };
      }
      return { kind: "error", message: denied ? "spawnSync git EACCES" : "spawnSync git ENOENT" };
    };
    return run();
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
};
