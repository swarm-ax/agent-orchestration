import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import process from "node:process";

import { engineFile } from "./engine-paths.ts";
import { skillFile } from "./skill-dir.ts";

// The bundle build puts the source of engine/bridge.py here: the skill does not ship it.
const EMBEDDED: string = "";
const LOADER =
  "import sys\n" +
  "source, script = sys.argv.pop(1), sys.argv.pop(1)\n" +
  'exec(compile(source, "bridge.py", "exec"), {"__name__": "__main__", "ORCH_SCRIPT": script})';

/** bridge.py of this checkout; the bundle has no such file. */
export const bridge = engineFile("bridge.py");

function readable(path: string): boolean {
  try {
    accessSync(path, constants.R_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function hasBridge(scripts?: string): boolean {
  const ok = EMBEDDED !== "" || readable(bridge);
  return ok && (scripts === undefined || readable(join(scripts, "orch.py")));
}

/**
 * The `python3` arguments that run bridge.py: the file of the checkout `dir` or of this one, else
 * the copy that the bundle carries, over the installed skill's `orch.py`.
 */
export function bridgeArgs(dir = "", env: NodeJS.ProcessEnv = process.env): string[] {
  const file = isAbsolute(dir) ? join(dir, "bridge.py") : bridge;
  if (EMBEDDED === "" || readable(file)) return ["-I", file];
  return ["-I", "-c", LOADER, EMBEDDED, skillFile("scripts/orch.py", env)];
}
