import { dirname, isAbsolute, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

/**
 * A file of the installed skill. The launcher names that folder's `scripts/orch.py` in
 * `AO_PYTHON_CLI`: a native binary's own module URL is the build machine's checkout, which a user's
 * host does not have. Without the launcher this is the checkout's skill.
 */
export function skillFile(name: string): string {
  const cli = process.env.AO_PYTHON_CLI ?? "";
  if (isAbsolute(cli)) return join(dirname(dirname(cli)), name);
  return join(fileURLToPath(new URL("../../skills/agent-orchestration", import.meta.url)), name);
}
