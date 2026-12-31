import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";

import { expandUser, pyJoin } from "../shared/paths.ts";
import { deferNow } from "../shared/result.ts";
import type { Env } from "./probe-live-args.ts";

export type AgyCaller = {
  readonly cwd: string;
  readonly env: Env;
};

export type AgyPlan = {
  readonly command: string;
  readonly args: string[];
  readonly options: { cwd: string; env: Env; timeout: number; stdio: ["ignore", "pipe", "pipe"] };
};

/** `shutil.which`: an executable path that is not a directory. */
export function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return !statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// Keep the exact path checked during discovery, including symlink/.. traversal.
export function resolveAgy(
  { cwd, env, home }: AgyCaller & { readonly home: unknown },
  executable: (path: string) => boolean = isExecutable,
): AgyPlan | undefined {
  if (!isAbsolute(cwd)) deferNow("agy requires an absolute caller cwd");
  const path = Object.hasOwn(env, "PATH") ? env.PATH : undefined;
  if (path === "") return undefined;
  const child: Record<string, string | undefined> = { ...env };
  for (const dir of (path ?? "/bin:/usr/bin").split(":")) {
    const command = pyJoin(pyJoin(cwd, dir), "agy");
    if (!executable(command)) continue;
    if (home !== undefined && typeof home !== "string") deferNow("unknown probe account");
    if (home !== undefined && home !== "")
      child.HOME =
        expandUser(home, child.HOME) ?? deferNow("agy home needs caller account resolution");
    return {
      command,
      args: ["-p", "/usage", "--output-format", "json"],
      options: { cwd, env: child, timeout: 20000, stdio: ["ignore", "pipe", "pipe"] },
    };
  }
  return undefined;
}
