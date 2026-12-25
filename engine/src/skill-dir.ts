import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The command as SKILL.md names it, relative to the skill folder. New action lines name it, not
 * `orch.py`, which PR 5b removes (R5 on #618).
 */
export const SKILL_COMMAND = "scripts/orch";

/**
 * A file of the installed skill. The launcher names that folder's `scripts/orch.py` in
 * `AO_PYTHON_CLI`: a native binary's own module URL is the build machine's checkout, which a user's
 * host does not have. Without the launcher this is the checkout's skill.
 */
export function skillFile(name: string): string {
  const cli = process.env.AO_PYTHON_CLI ?? "";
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
