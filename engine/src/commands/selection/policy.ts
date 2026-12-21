import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { policyDecision, type FieldCheck } from "../../core/entry.ts";
import { checkoutRoot, parseSurface, readPolicy } from "./io.ts";
import {
  deferNow,
  flagText,
  guarded,
  handled,
  readFlags,
  type SelectionEnv,
  type SelectionResult,
} from "./types.ts";

const PLAIN = [
  "Implement",
  "Review",
  "PR",
  "Land",
  "Evidence",
  "Verification",
  "Checkpoints",
  "Conversations",
  "Surface",
];
/** Plain fields have no typed grammar; any other key (or a bad Surface) needs the Python checks. */
const check: FieldCheck = (key, value) => {
  if (!PLAIN.includes(key) || (key === "Surface" && parseSurface(value) === null))
    deferNow("typed policy field");
  return [];
};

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
    let policy = readPolicy(dir, check, false);
    if (!policy.found && realpathSync(checkoutRoot(dir)) !== realpathSync(dir))
      policy = readPolicy(checkoutRoot(dir), check, false);
    if (policy.warnings.length + policy.errors.length > 0) deferNow("policy diagnostics");
    const decision = policyDecision(policy, "");
    if (!decision.ok) deferNow("policy needs the Python checks");
    if (!policy.found) return handled(0, [decision.line]);
    const full = flags.has("--full");
    const lines = [...policy.fields].map(([key, raw]) => {
      const points = Array.from(raw);
      return `${key}: ${full || points.length <= 220 ? raw : points.slice(0, 200).join("").trimEnd() + " … (rerun with --full)"}`;
    });
    return handled(0, [`policy: ${policy.source}`, ...lines, decision.line]);
  });
}
