import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";

import { shellQuote } from "../shell.ts";

export const PATH = `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`;
export const GIT_CONFIG = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
export const PYTHON_PATHS = [
  ...new Set(
    PATH.split(":")
      .flatMap((dir) => ["python", "python3"].map((name) => join(dir, name)))
      .filter(fs.existsSync)
      .map((path) => fs.realpathSync(path)),
  ),
];

export function command(exe: string, args: string[], cwd: string, home: string): string {
  const date = "2026-01-01T00:00:00Z";
  const env = {
    PATH,
    HOME: home,
    LANG: "C.UTF-8",
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date,
    ...GIT_CONFIG,
  };
  const out = spawnSync(exe, args, { cwd, env, encoding: "utf8", timeout: 25_000 });
  if (out.status !== 0)
    throw new Error(`${exe} ${args[0]}: ${out.error?.message ?? out.stderr.trim().split("\n")[0]}`);
  return out.stdout.trim();
}

export function pythonVeto(dir: string, mark: string): string {
  fs.mkdirSync(dir);
  fs.writeFileSync(join(dir, "python3"), `#!/bin/sh\n: > ${shellQuote(mark)}\nexit 97\n`, {
    mode: 0o700,
  });
  fs.symlinkSync("python3", join(dir, "python"));
  return dir;
}
