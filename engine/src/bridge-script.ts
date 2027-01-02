import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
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

function diskOrch(file: string): string | undefined {
  try {
    return join(dirname(dirname(realpathSync(file))), "skills/agent-orchestration/scripts/orch.py");
  } catch {
    return undefined;
  }
}

/** Disk bridge.py when the runtime will execute it, or undefined when the embedded loader runs. */
export function activeBridge(dir = ""): string | undefined {
  const file = isAbsolute(dir) ? join(dir, "bridge.py") : bridge;
  return readable(file) ? file : undefined;
}

export function hasBridge(scripts?: string): boolean {
  const file = activeBridge();
  const scriptsOk = scripts === undefined || readable(join(scripts, "orch.py"));
  if (file !== undefined) {
    const target = diskOrch(file);
    return target !== undefined && readable(target) && scriptsOk;
  }
  return EMBEDDED !== "" && scriptsOk;
}

/**
 * The `python3` arguments that run bridge.py: the file of the checkout `dir` or of this one, else
 * the copy that the bundle carries, over the installed skill's `orch.py`.
 */
export function bridgeArgs(dir = "", env: NodeJS.ProcessEnv = process.env): string[] {
  const file = isAbsolute(dir) ? join(dir, "bridge.py") : bridge;
  if (EMBEDDED === "" || activeBridge(dir) !== undefined) return ["-I", file];
  return ["-I", "-c", LOADER, EMBEDDED, skillFile("scripts/orch.py", env)];
}
