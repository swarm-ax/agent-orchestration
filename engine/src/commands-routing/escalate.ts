import { resolve } from "node:path";

import * as models from "../reviewer-selection/entry.ts";
import { skillFile } from "../skill-dir.ts";
import { parseFlags, text, type Flags, type Spec } from "./argv.ts";
import { runHostedEscalation } from "./escalate-host.ts";
import { invalidOffers, escalationRoute } from "./escalate-inputs.ts";
import { offeredPairs } from "./inputs.ts";
import { hasEscalationHost, requireQuietState } from "./quiet-state.ts";
import { NO_OFFERS } from "./select.ts";
import { deferNow, guarded, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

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
    "--findings": "digits",
    "--run-id": null,
    "--to": null,
  },
  switches: ["--dry-run", "--approved"],
  required: ["--role", "--ref", "--current", "--cause", "--available"],
};

/** The refusals that need the bundled catalog; anything that passes them is a decision. */
function catalogRefusal(
  flags: Flags,
  pairs: readonly string[],
  env: RoutingEnv,
): RoutingResult | null {
  try {
    const catalog = models.loadCatalog(skillFile("catalog.yaml"), resolve(env.cwd, env.assetsPath));
    return escalationRoute(flags, pairs, catalog, models.resolver(catalog)).refusal ?? null;
  } catch (error) {
    if (error instanceof models.Defer) return deferNow(error.message);
    throw error;
  }
}

/**
 * `orch.py escalate`: input refusals on a quiet host and same-model effort steps on a configured host.
 */
export function runEscalate(argv: readonly string[], env: RoutingEnv): RoutingResult {
  return guarded(() => {
    const flags = parseFlags(ESCALATE, argv);
    if (hasEscalationHost(env)) return runHostedEscalation(flags, env);
    requireQuietState(env);
    const pairs = offeredPairs(text(flags, "--available"), env, "escalate");
    if (pairs.length === 0) return handled(2, [NO_OFFERS]);
    const invalid = invalidOffers(pairs);
    if (invalid !== undefined) return invalid;
    return (
      catalogRefusal(flags, pairs, env) ??
      deferNow("the next rung needs the gate, quota state and ledger")
    );
  });
}
