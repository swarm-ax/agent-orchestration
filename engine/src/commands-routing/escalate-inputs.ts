import { statSync } from "node:fs";

import { expandUser, pyJoin } from "../commands/shared/paths.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import * as models from "../reviewer-selection/entry.ts";
import { text, type Flags } from "./argv.ts";
import { fix, matchOffer, unpaired } from "./escalate-approved.ts";
import { readRef } from "./escalate-ref.ts";
import { shown, type Current, type Escalation } from "./escalate-step.ts";
import {
  badPairs,
  badPairsNote,
  offeredPairs,
  parseRung,
  requireInlineText,
  type Rung,
} from "./inputs.ts";
import { deferNow, type GivenPaths, type RoutingEnv, type RoutingResult } from "./types.ts";

export function invalidOffers(pairs: readonly string[]): RoutingResult | undefined {
  const bad = badPairs(pairs);
  if (bad.length > 0)
    return fix(
      "--available entries are not provider:model: " + badPairsNote(bad),
      "--available (comma-separated <provider>:<model-id> pairs as discovery lists them)",
    );
  return undefined;
}

/** The flags each role needs, in the order `_escalation_inputs` asks for them. */
function missing(
  flags: Flags,
  catalog: models.Catalog,
  lookup: models.Resolve,
): RoutingResult | null {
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
  const lone = unpaired(flags.has("--approved"), text(flags, "--to"), lookup);
  if (lone !== undefined) return lone;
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

export function escalationRoute(
  flags: Flags,
  pairs: readonly string[],
  catalog: models.Catalog,
  lookup: models.Resolve,
): { route: Current; refusal?: never } | { route?: never; refusal: RoutingResult } {
  const rung = parseRung(text(flags, "--current"));
  const model = rung === undefined ? undefined : lookup(rung.model, true, true)[0];
  if (rung === undefined || model === undefined)
    return {
      refusal: fix(
        "--current is not a catalog provider:model@effort",
        "--current (provider:model@effort, as log --requested takes it)",
      ),
    };
  const refusal = missing(flags, catalog, lookup);
  if (refusal !== null) return { refusal };
  const { pair, ambiguous } = matchOffer(pairs, lookup, rung);
  if (ambiguous)
    return {
      refusal: fix(
        "--current pair is ambiguous",
        "--current (an exact provider:model@effort from --available)",
      ),
    };
  if (pair === undefined)
    return {
      refusal: fix(
        "--current does not match current discovery",
        "--current or run select with current discovery",
      ),
    };
  const cut = pair.indexOf(":");
  const advertised = {
    provider: pair.slice(0, cut),
    model: pair.slice(cut + 1).trim(),
    effort: rung.effort,
  };
  return {
    route: {
      rung: advertised,
      pair,
      model,
      label: shown(`${advertised.provider}:${advertised.model}`, rung.effort).label,
    },
  };
}

export function ignoredRoleFlags(flags: Flags, role: string): string[] {
  const cross =
    role === "orchestrator"
      ? ["--complexity", "--risk", "--implementer"]
      : role === "reviewer"
        ? ["--coordination"]
        : ["--coordination", "--implementer"];
  const ignored = cross.filter((key) => text(flags, key) !== "");
  return ignored.length === 0 ? [] : [`note: ignored for --role ${role}: ${ignored.join(", ")}`];
}

export function inputs(flags: Flags, current: Rung): Escalation {
  const role = text(flags, "--role");
  const rawFindings = text(flags, "--findings");
  const findings = rawFindings === "" ? undefined : Number(rawFindings);
  if (findings !== undefined && !Number.isSafeInteger(findings))
    deferNow("escalation role inputs need Python");
  const rawRef = text(flags, "--ref");
  const ref = cleanRef(rawRef);
  if (ref === null) deferNow("escalation ref or checkout");
  const toRaw = text(flags, "--to");
  return {
    role,
    ref,
    read: readRef(rawRef, ref),
    advised: rawRef,
    printed: rawRef.includes("://") ? rawRef : ref,
    cause: text(flags, "--cause"),
    complexity: text(flags, "--complexity"),
    risk: text(flags, "--risk"),
    coordination: text(flags, "--coordination"),
    implementer: role === "reviewer" ? requireInlineText(text(flags, "--implementer")) : "",
    findings,
    current,
    approved: flags.has("--approved"),
    toRaw,
    to: parseRung(toRaw),
  };
}

export const hostedOffers = (flags: Flags): string[] =>
  offeredPairs(requireInlineText(text(flags, "--available")));

/** Python repeats these flags, as typed, in the commands it prints. */
export function givenPaths(flags: Flags): GivenPaths {
  const given: GivenPaths = {};
  for (const name of ["assets", "catalog", "ledger"] as const)
    if (flags.has(`--${name}`)) given[name] = text(flags, `--${name}`);
  return given;
}

/** Python's `os.path.isdir`: a path it cannot read is no directory. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The repository name the call gives. argparse reads `--repo` as `--repo-name`, but when its value
 * names a directory Python takes it as the checkout, and repeats it in the commands it prints.
 */
export function repositoryName(flags: Flags, env: RoutingEnv, argv: readonly string[]): string {
  const checkout = (value: string): boolean => {
    const path = expandUser(value, env.env.HOME);
    return path === undefined || isDirectory(pyJoin(env.cwd, path));
  };
  argv.forEach((token, at) => {
    const value = token === "--repo" ? argv[at + 1] : token.startsWith("--repo=") && token.slice(7);
    if (typeof value === "string" && value !== "" && checkout(value))
      deferNow("escalation --repo checkout");
  });
  return text(flags, "--repo-name");
}
