import { resolve } from "node:path";

import { strip } from "../core/yaml.ts";
import * as models from "../reviewer-selection/entry.ts";
import { skillFile } from "../skill-dir.ts";
import { parseFlags, text, type Flags, type Spec } from "./argv.ts";
import { runHostedEscalation } from "./escalate-host.ts";
import {
  badPairs,
  badPairsNote,
  offeredPairs,
  parseRung,
  requireInlineText,
  type Rung,
} from "./inputs.ts";
import { hasEscalationHost, requireQuietState } from "./quiet-state.ts";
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
    "--findings": "digits",
    "--run-id": null,
    "--to": null,
  },
  switches: ["--dry-run", "--approved"],
  required: ["--role", "--ref", "--current", "--cause", "--available"],
};

const fix = (problem: string, what: string): RoutingResult =>
  handled(1, ["error: " + problem, action(`fix ${what} and rerun escalate`)]);

const notInCatalog = (): RoutingResult =>
  fix(
    "--current is not a catalog provider:model@effort",
    "--current (provider:model@effort, as log --requested takes it)",
  );

/** The flags each role needs, in the order `_escalation_inputs` asks for them. */
function missing(flags: Flags, catalog: models.Catalog): RoutingResult | null {
  const role = text(flags, "--role");
  if (text(flags, "--ref") === "")
    return fix(
      "--role, --cause and --ref are required",
      "--role implementer|reviewer|orchestrator, --cause rework|findings|status and --ref ITEM",
    );
  if (role !== "implementer" && text(flags, "--cause") === "findings" && !flags.has("--findings"))
    return fix(
      "--findings N is required for --cause findings",
      "--findings (required for --cause findings)",
    );
  if (flags.has("--approved") || text(flags, "--to") !== "")
    deferNow("--approved and --to need Python");
  if (role === "orchestrator")
    return text(flags, "--coordination") === ""
      ? fix(
          "--coordination 0|1|2 is required for --role orchestrator",
          "--coordination (0|1|2 required for --role orchestrator)",
        )
      : null;
  if (text(flags, "--complexity") === "" || text(flags, "--risk") === "")
    return fix(
      `--complexity and --risk are required for --role ${role}`,
      `--complexity/--risk (required for --role ${role})`,
    );
  if (role !== "reviewer") return null;
  const implementer = requireInlineText(text(flags, "--implementer"));
  if (models.resolveImplementer(catalog, implementer) !== undefined) return null;
  return fix(
    "--implementer (the implementing model) is required for --role reviewer and must be in the catalog",
    "--implementer (required for --role reviewer; the implementing <model-id>)",
  );
}

/** `_match_catalog_offer`: the exact route, or the one offer of that catalog model in the provider. */
function matchOffer(
  pairs: readonly string[],
  lookup: models.Resolve,
  rung: Rung,
): "one" | "none" | "ambiguous" {
  const offers = new Map<string, string>();
  for (const pair of pairs) {
    const cut = pair.indexOf(":");
    const advertised = pair.slice(0, cut);
    if (advertised.toLowerCase() !== rung.provider.toLowerCase()) continue;
    const raw = strip(pair.slice(cut + 1));
    if (advertised === rung.provider || !offers.has(raw)) offers.set(raw, pair);
  }
  if (offers.has(rung.model)) return "one";
  const [model, ambiguous] = lookup(rung.model, false, true);
  if (model === undefined) return ambiguous ? "ambiguous" : "none";
  const matches = [...offers.keys()].filter((raw) => lookup(raw, true, true)[0] === model);
  if (matches.length === 1) return "one";
  return matches.length > 1 ? "ambiguous" : "none";
}

/** The refusals that need the bundled catalog; anything that passes them is a decision. */
function catalogRefusal(
  flags: Flags,
  pairs: readonly string[],
  rung: Rung,
  env: RoutingEnv,
): RoutingResult | null {
  try {
    const catalog = models.loadCatalog(skillFile("catalog.yaml"), resolve(env.cwd, env.assetsPath));
    const lookup = models.resolver(catalog);
    if (lookup(rung.model, true, true)[0] === undefined) return notInCatalog();
    const lacking = missing(flags, catalog);
    if (lacking !== null) return lacking;
    const match = matchOffer(pairs, lookup, rung);
    if (match === "ambiguous")
      return fix(
        "--current pair is ambiguous",
        "--current (an exact provider:model@effort from --available)",
      );
    return match === "none"
      ? fix(
          "--current does not match current discovery",
          "--current or run select with current discovery",
        )
      : null;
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
    const bad = badPairs(pairs);
    if (bad.length > 0)
      return fix(
        "--available entries are not provider:model: " + badPairsNote(bad),
        "--available (comma-separated <provider>:<model-id> pairs as discovery lists them)",
      );
    const rung = parseRung(text(flags, "--current"));
    if (rung === undefined) return notInCatalog();
    return (
      catalogRefusal(flags, pairs, rung, env) ??
      deferNow("the next rung needs the gate, quota state and ledger")
    );
  });
}
