import { text } from "./argv.ts";
import { assetsPresent } from "./assets-shape.ts";
import { runHostedEscalation } from "./escalate-host.ts";
import { invalidOffers } from "./escalate-inputs.ts";
import { catalogRefusal, escalationOptions } from "./escalate-options.ts";
import { offeredPairs } from "./inputs.ts";
import { hasEscalationHost, requireQuietState } from "./quiet-state.ts";
import { NO_OFFERS } from "./select.ts";
import { deferNow, guarded, handled, type RoutingEnv, type RoutingResult } from "./types.ts";

/**
 * `orch.py escalate`: input refusals on a quiet host and same-model effort steps on a configured host.
 */
export function runEscalate(argv: readonly string[], caller: RoutingEnv): RoutingResult {
  return guarded(() => {
    const { env, flags } = escalationOptions(argv, caller);
    const catalog = text(flags, "--catalog");
    if (hasEscalationHost(env) || env.ledgerPath !== undefined || catalog !== "")
      return runHostedEscalation(flags, env, argv);
    requireQuietState(env);
    const pairs = offeredPairs(text(flags, "--available"), env, "escalate");
    if (pairs.length === 0) return handled(2, [NO_OFFERS]);
    const invalid = invalidOffers(pairs);
    if (invalid !== undefined) return invalid;
    const refusal = catalogRefusal(flags, pairs, env);
    if (refusal !== null) return refusal;
    if (assetsPresent(env)) return runHostedEscalation(flags, env, argv);
    return deferNow("the next rung needs the gate, quota state and ledger");
  });
}
