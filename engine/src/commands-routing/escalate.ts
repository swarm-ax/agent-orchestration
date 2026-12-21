import { parseFlags, text, type Spec } from "./argv.ts";
import {
  badPairs,
  badPairsNote,
  offeredPairs,
  parsesAsRung,
  requireEmptySandbox,
} from "./inputs.ts";
import { NO_OFFERS } from "./select.ts";
import {
  action,
  deferNow,
  guarded,
  handled,
  type RoutingEnv,
  type RoutingResult,
} from "./types.ts";

const ESCALATE: Spec = {
  command: "escalate",
  usage: "usage: orch.py escalate [options]",
  valued: {
    "--role": ["implementer", "reviewer", "orchestrator"],
    "--ref": null,
    "--current": null,
    "--cause": ["rework", "findings", "status"],
    "--available": null,
    "--complexity": ["trivial", "standard", "hard", "frontier"],
    "--risk": ["low", "medium", "high"],
    "--coordination": "coordination",
    "--implementer": null,
  },
  switches: ["--dry-run"],
  required: ["--role", "--ref", "--current", "--cause", "--available"],
};

const fix = (problem: string, what: string): RoutingResult =>
  handled(1, ["error: " + problem, action(`fix ${what} and rerun escalate`)]);

/**
 * `orch.py escalate`: argparse errors and the input refusals that come before any catalog lookup.
 * A decision (a rung, a cap, an ask) is logged to the ledger by Python, so it defers.
 */
export function runEscalate(argv: readonly string[], env: RoutingEnv): RoutingResult {
  return guarded(() => {
    const flags = parseFlags(ESCALATE, argv);
    requireEmptySandbox(env);
    const pairs = offeredPairs(text(flags, "--available"));
    if (pairs.length === 0) return handled(2, [NO_OFFERS]);
    const bad = badPairs(pairs);
    if (bad.length > 0)
      return fix(
        "--available entries are not provider:model: " + badPairsNote(bad),
        "--available (comma-separated <provider>:<model-id> pairs as discovery lists them)",
      );
    if (!parsesAsRung(text(flags, "--current")))
      return fix(
        "--current is not a catalog provider:model@effort",
        "--current (provider:model@effort, as log --requested takes it)",
      );
    return deferNow("the next rung needs the catalog, quota state and ledger");
  });
}
