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

function isValidSkillDir(dir: string): boolean {
  if (!isAbsolute(dir)) return false;
  try {
    return statSync(dir).isDirectory() && statSync(join(dir, "SKILL.md")).isFile();
  } catch {
    return false;
  }
}

/**
 * A file of the installed skill. Returns the first valid candidate: explicit `AO_SKILL_DIR`
 * (absolute existing directory containing `SKILL.md`), then the launcher's `AO_PYTHON_CLI`
 * (`<skill>/scripts/orch.py`), then this module's checkout path. Invalid `AO_SKILL_DIR` values
 * are treated as unset so resolution matches base behavior across all transports.
 */
export function skillFile(
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const configured = env[SKILL_DIR_ENV];
  if (configured !== undefined && isValidSkillDir(configured)) return join(configured, name);
  const cli = env.AO_PYTHON_CLI ?? "";
  if (isAbsolute(cli)) return join(dirname(dirname(resolved(cli))), name);
  return join(fileURLToPath(new URL("../../skills/agent-orchestration", import.meta.url)), name);
}

/** Python resolves its own script before it looks for the skill folder around it. */
function resolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
