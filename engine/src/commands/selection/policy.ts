import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { checkoutRoot, loadPolicy, parseSurface } from "./policy-parse.ts";
import {
  deferNow,
  flagText,
  guarded,
  handled,
  readFlags,
  type SelectionEnv,
  type SelectionResult,
} from "./types.ts";

/** `orch.py policy` for a well-formed policy of plain fields; typed fields and modes defer. */
export function runPolicy(argv: readonly string[], env: SelectionEnv): SelectionResult {
  return guarded(() => {
    const flags = readFlags(argv, ["--repo", "--assets"], ["--full"]);
    const given = flagText(flags, "--repo", "");
    if (
      given !== "" &&
      statSync(resolve(env.cwd, given), { throwIfNoEntry: false })?.isDirectory() !== true
    )
      deferNow("--repo is not a directory");
    const dir = given === "" ? checkoutRoot(env.cwd) : resolve(env.cwd, given);
    let policy = loadPolicy(dir, false);
    if (!policy.found && realpathSync(checkoutRoot(dir)) !== realpathSync(dir))
      policy = loadPolicy(checkoutRoot(dir), false);
    if (!policy.found) return handled(0, ["ok: no policy found (defaults apply)"]);
    const surface = policy.fields.get("Surface");
    if (surface !== undefined && parseSurface(surface) === null) deferNow("invalid Surface");
    const full = flags.has("--full");
    const lines = [...policy.fields].map(([key, raw]) => {
      const points = Array.from(raw);
      return `${key}: ${full || points.length <= 220 ? raw : points.slice(0, 200).join("").trimEnd() + " … (rerun with --full)"}`;
    });
    return handled(0, [
      `policy: ${policy.source}`,
      ...lines,
      `ok: policy valid (${lines.length} field${lines.length === 1 ? "" : "s"})`,
    ]);
  });
}
