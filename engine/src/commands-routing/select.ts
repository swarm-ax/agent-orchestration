import { parseFlags, text, usageError, type Spec } from "./argv.ts";
import { badPairs, badPairsNote, offeredPairs, requireEmptySandbox } from "./inputs.ts";
import {
  action,
  deferNow,
  guarded,
  handled,
  type RoutingEnv,
  type RoutingResult,
} from "./types.ts";

const ROLES: readonly string[] = ["implementer", "reviewer", "orchestrator"];
export const NO_OFFERS = action("discover a model in a pool exposed by this harness and rerun");

const SELECT: Spec = {
  command: "select",
  usage: "usage: orch.py select [options] [--repo-dir DIR]",
  valued: {
    "--available": null,
    "--role": ROLES,
    "--complexity": ["trivial", "standard", "hard", "frontier"],
    "--risk": ["low", "medium", "high"],
    "--coordination": "coordination",
    "--implementer": null,
  },
  switches: [],
  required: [],
};

const stop = (rc: number, line: string, next: string): RoutingResult =>
  handled(rc, [line, action(next)]);

/**
 * `orch.py select`: argparse and argument-validation outcomes only. A selection that reaches the
 * catalog, quota state, ledger or a receipt defers to Python.
 */
export function runSelect(argv: readonly string[], env: RoutingEnv): RoutingResult {
  return guarded(() => {
    const flags = parseFlags(SELECT, argv);
    if (!flags.has("--available"))
      usageError(
        SELECT,
        "the following arguments are required: --available (or --override P:M@E --reason TEXT)",
      );
    requireEmptySandbox(env);
    const pairs = offeredPairs(text(flags, "--available"));
    if (pairs.length === 0) return handled(2, [NO_OFFERS]);
    const bad = badPairs(pairs);
    if (bad.length > 0)
      return stop(
        1,
        "note: --available entries are not provider:model: " + badPairsNote(bad),
        "fix --available (comma-separated <provider>:<model-id> pairs as discovery lists them) and rerun select; dispatch only the model its action line names",
      );
    const role = text(flags, "--role");
    const implementer = text(flags, "--implementer");
    if (role === "orchestrator") {
      if (implementer !== "")
        return stop(
          1,
          "error: --implementer cannot be used with --role orchestrator",
          "fix select arguments (drop --implementer for --role orchestrator) and rerun select",
        );
      if (text(flags, "--coordination") === "")
        return stop(
          1,
          "error: --coordination 0|1|2 is required for --role orchestrator",
          "fix --coordination (0|1|2 required for --role orchestrator) and rerun select",
        );
      return deferNow("orchestrator ladder needs assets and quota state");
    }
    if (role === "implementer" && implementer !== "")
      return stop(
        1,
        "error: --implementer cannot be used with --role implementer",
        "fix select arguments (use --role reviewer with --implementer, or drop --implementer) and rerun select",
      );
    if (role === "reviewer" && implementer === "")
      return stop(
        1,
        "error: --implementer is required for --role reviewer",
        "fix --implementer (required for --role reviewer) and rerun select",
      );
    const effective = role || (implementer !== "" ? "reviewer" : "implementer");
    if (text(flags, "--complexity") === "" || text(flags, "--risk") === "")
      return stop(
        1,
        `error: --complexity and --risk are required for --role ${effective}`,
        `fill --complexity and --risk from classify for --role ${effective}, then rerun select`,
      );
    return deferNow("ranking needs the catalog, assets and quota state");
  });
}
