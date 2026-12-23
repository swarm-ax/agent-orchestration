import { parseFlags, text, type Spec } from "./argv.ts";
import { offeredPairs } from "./inputs.ts";
import { requireQuietState } from "./quiet-state.ts";
import {
  action,
  deferNow,
  guarded,
  handled,
  type RoutingEnv,
  type RoutingResult,
} from "./types.ts";

const DEFER: Spec = {
  command: "defer",
  usage: "usage: orch.py defer [options] [--assets F] [--catalog F] [--now ISO]",
  valued: {
    "--ref": null,
    "--role": ["implementer", "reviewer", "orchestrator"],
    "--complexity": ["trivial", "standard", "hard", "frontier"],
    "--risk": ["low", "medium", "high"],
    "--coordination": "coordination",
    "--available": null,
    "--implementer": null,
    "--needs": null,
    "--after": null,
  },
  switches: ["--on-recovery"],
  required: ["--ref"],
};

const refuse = (problem: string, next: string): RoutingResult =>
  handled(1, ["error: " + problem, action(next)]);

type Given = {
  role: string;
  implementer: string;
  complexity: string;
  risk: string;
  coordination: string;
  available: string;
};

function orchestratorRefusal(given: Given): RoutingResult | null {
  const rerun = "rerun defer --role orchestrator with --coordination 0|1|2 and --available";
  if (given.complexity !== "" || given.risk !== "" || given.implementer !== "")
    return refuse(
      "defer --role orchestrator does not accept worker flags (--complexity/--risk/--implementer/--ui/--prefer-family/--below-tier)",
      rerun,
    );
  if (given.coordination === "" || given.available === "")
    return refuse("defer --role orchestrator requires --coordination 0|1|2 and --available", rerun);
  return null;
}

function workerRefusal(given: Given, effective: string): RoutingResult | null {
  if (given.coordination !== "")
    return refuse(
      `--coordination only applies with --role orchestrator (got --role ${effective})`,
      "rerun defer with --role orchestrator --coordination 0|1|2 (or omit --coordination)",
    );
  if (given.complexity === "" || given.risk === "" || given.available === "")
    return refuse(
      "defer requires --complexity, --risk, and --available (or --user-hold)",
      "rerun defer with --complexity, --risk, and --available (or pass --user-hold)",
    );
  if (effective === "reviewer" && given.implementer === "")
    return refuse(
      "defer --role reviewer requires --implementer <model-id>",
      "rerun defer --role reviewer with --implementer <model-id>",
    );
  if (given.role === "implementer" && given.implementer !== "")
    return refuse(
      "--implementer only applies with --role reviewer",
      "rerun defer with --role reviewer --implementer <model-id> (or omit --implementer)",
    );
  return null;
}

/**
 * `orch.py defer`: the argument-validation refusals that precede any catalog, quota or ledger
 * access. A gate verdict (dispatch refusal, staged or recorded deferral) defers to Python.
 */
export function runDefer(argv: readonly string[], env: RoutingEnv): RoutingResult {
  return guarded(() => {
    const flags = parseFlags(DEFER, argv);
    requireQuietState(env);
    const available = offeredPairs(text(flags, "--available")).join(",");
    if (text(flags, "--ref") === "")
      return refuse("defer requires --ref <item>", "rerun defer with --ref <item>");
    if (
      text(flags, "--needs") !== "" ||
      text(flags, "--after") !== "" ||
      flags.has("--on-recovery")
    )
      return refuse(
        "--needs, --after, and --on-recovery require --user-hold",
        "rerun defer with --user-hold (or omit --needs/--after/--on-recovery)",
      );
    const given: Given = {
      role: text(flags, "--role"),
      implementer: text(flags, "--implementer"),
      complexity: text(flags, "--complexity"),
      risk: text(flags, "--risk"),
      coordination: text(flags, "--coordination"),
      available,
    };
    const effective = given.role || (given.implementer !== "" ? "reviewer" : "implementer");
    const refusal =
      effective === "orchestrator" ? orchestratorRefusal(given) : workerRefusal(given, effective);
    if (refusal !== null) return refusal;
    return deferNow("the gate verdict needs the catalog, quota state and ledger");
  });
}
