import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { isAbsolute, join } from "node:path";

/** The interpreter that holds the shared flock: one absolute path, plus the absolute PATH it runs with. */
export type Python = { exe: string; path: string };

/**
 * The first regular, executable `python3` on an absolute entry of the caller's PATH. A relative or
 * empty entry would resolve against this process's directory and a missing PATH would fall back to
 * the OS default, so neither counts. This only resolves the interpreter; it never touches lease files.
 */
export function findPython(env: Readonly<Record<string, string | undefined>>): Python | undefined {
  const dirs = (env.PATH ?? "").split(":").filter((dir) => isAbsolute(dir));
  for (const dir of dirs) {
    const exe = join(dir, "python3");
    try {
      if (!fs.statSync(exe).isFile()) continue;
      fs.accessSync(exe, fs.constants.X_OK);
      return { exe, path: dirs.join(":") };
    } catch {
      // Not here, or not runnable: look at the next entry.
    }
  }
  return undefined;
}

export function runPython(python: Python, code: string, stdin: number | "ignore"): boolean {
  const run = spawnSync(python.exe, ["-I", "-S", "-c", code], {
    env: { PATH: python.path },
    stdio: [stdin, "ignore", "ignore"],
  });
  return run.status === 0;
}
