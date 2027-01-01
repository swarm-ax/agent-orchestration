import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";

import { expandUser, pyJoin } from "../shared/paths.ts";
import { deferNow } from "../shared/result.ts";
import type { Env } from "./probe-live-args.ts";
import type { ProbeCaller } from "./probe-paths.ts";

export type AgyCaller = {
  readonly cwd: string;
  readonly env: Env;
  readonly userPath?: ProbeCaller["userPath"];
};

export type AgyPlan = {
  /** Every agy on PATH, in the order to try while none has started. */
  readonly commands: readonly string[];
  readonly args: string[];
  readonly options: { cwd: string; env: Env; timeout: number };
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
  { cwd, env, home, userPath }: AgyCaller & { readonly home: unknown },
  executable: (path: string) => boolean = isExecutable,
): AgyPlan | undefined {
  if (!isAbsolute(cwd)) deferNow("agy requires an absolute caller cwd");
  const path = Object.hasOwn(env, "PATH") ? env.PATH : undefined;
  if (path === "") return undefined;
  const child: Record<string, string | undefined> = { ...env };
  const commands = (path ?? "/bin:/usr/bin")
    .split(":")
    .map((dir) => pyJoin(pyJoin(cwd, dir), "agy"))
    .filter((command) => executable(command));
  if (commands.length === 0) return undefined;
  if (home !== undefined && typeof home !== "string") deferNow("unknown probe account");
  const unknownHome = "agy home needs caller account resolution";
  if (home !== undefined && home !== "")
    child.HOME =
      userPath?.(home, true, unknownHome).shown ??
      expandUser(home, child.HOME) ??
      deferNow(unknownHome);
  return {
    commands,
    args: ["-p", "/usage", "--output-format", "json"],
    options: { cwd, env: child, timeout: 20000 },
  };
}
