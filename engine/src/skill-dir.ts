import { realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The command as SKILL.md names it, relative to the skill folder. New action lines name it, not
 * `orch.py`, which PR 5b removes (R5 on #618).
 */
export const SKILL_COMMAND = "scripts/orch";

/** Environment variable that explicitly names the installed skill folder. */
export const SKILL_DIR_ENV = "AO_SKILL_DIR";

/** Raised when `AO_SKILL_DIR` is set to a path that is not a valid skill directory. */
export class SkillDirError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SkillDirError";
  }
}

function validateSkillDir(dir: string): string {
  if (!isAbsolute(dir)) {
    throw new SkillDirError(`AO_SKILL_DIR must be an absolute path (got ${JSON.stringify(dir)})`);
  }
  let isDir = false;
  try {
    isDir = statSync(dir).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    throw new SkillDirError(`AO_SKILL_DIR is not an existing directory: ${dir}`);
  }
  let hasSkillMd = false;
  try {
    hasSkillMd = statSync(join(dir, "SKILL.md")).isFile();
  } catch {
    hasSkillMd = false;
  }
  if (!hasSkillMd) {
    throw new SkillDirError(`AO_SKILL_DIR does not contain SKILL.md: ${dir}`);
  }
  return dir;
}

/**
 * Resolve the installed skill folder. Checks `AO_SKILL_DIR` first (validated), then the launcher's
 * `AO_PYTHON_CLI` (`<skill>/scripts/orch.py`), then this module's URL in the checkout.
 */
function resolveSkillDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  moduleUrl: string = import.meta.url,
): string {
  const configured = env[SKILL_DIR_ENV];
  if (configured !== undefined && configured !== "") return validateSkillDir(configured);
  const cli = env.AO_PYTHON_CLI ?? "";
  if (isAbsolute(cli)) return dirname(dirname(resolved(cli)));
  return fileURLToPath(new URL("../../skills/agent-orchestration", moduleUrl));
}

/**
 * Validate `AO_SKILL_DIR` when it is set (non-empty). Valid directories without a `version:` line
 * are accepted (Python records `"unknown"`). Throws `SkillDirError` naming `AO_SKILL_DIR` when
 * invalid.
 */
export function assertSkillDirEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const configured = env[SKILL_DIR_ENV];
  if (configured !== undefined && configured !== "") validateSkillDir(configured);
}

/**
 * A file of the installed skill. Prefers `AO_SKILL_DIR`, then `AO_PYTHON_CLI`, then this module's
 * checkout path.
 */
export function skillFile(
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return join(resolveSkillDir(env), name);
}

/** Python resolves its own script before it looks for the skill folder around it. */
function resolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
