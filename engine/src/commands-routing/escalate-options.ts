import { resolve } from "node:path";

import { flagStamp, stampToNow } from "../commands/ledger/clock.ts";
import { pythonRegex } from "../parity/regex.ts";
import * as models from "../reviewer-selection/entry.ts";
import { skillFile } from "../skill-dir.ts";
import { parseFlags, text, type Flags, type Spec } from "./argv.ts";
import { escalationRoute } from "./escalate-inputs.ts";
import { requirePlainPath } from "./quiet-state.ts";
import { deferNow, type RoutingEnv, type RoutingResult } from "./types.ts";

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
    "--assets": null,
    "--catalog": null,
    "--ledger": null,
    "--now": null,
    "--repo-name": null,
  },
  switches: ["--dry-run", "--approved", "--full"],
  required: ["--role", "--ref", "--current", "--cause", "--available"],
};

const BLANK_RE = pythonRegex(String.raw`^\s*\Z`);

export function escalationOptions(
  argv: readonly string[],
  caller: RoutingEnv,
): { env: RoutingEnv; flags: Flags } {
  const paths = new Map<string, string[]>([
    ["--assets", []],
    ["--catalog", []],
    ["--ledger", []],
  ]);
  const flags = parseFlags(ESCALATE, argv, paths);
  // Python refuses any blank occurrence, even one a later value replaces, and writes nothing.
  if ([...paths.values()].flat().some((value) => BLANK_RE.test(value)))
    deferNow("escalation blank path");
  const now = text(flags, "--now");
  const stamp = now === "" ? undefined : flagStamp(now);
  const ledger = text(flags, "--ledger");
  const assets = text(flags, "--assets");
  const env: RoutingEnv = {
    cwd: caller.cwd,
    assetsPath: assets || caller.assetsPath,
    repoRoot: caller.repoRoot,
    env: caller.env,
    selectHooks: caller.selectHooks,
    selectCapture: caller.selectCapture,
    lockMeter: caller.lockMeter,
    ledgerPath: ledger || caller.ledgerPath,
    clock: stamp === undefined ? caller.clock : { ...stampToNow(stamp), stamp },
    lockBudget: caller.lockBudget,
  };
  requirePlainPath(env);
  if (ledger.startsWith("~") || ledger.endsWith("/") || ledger.split("/").includes(".."))
    deferNow("escalation ledger path form");
  const catalog = text(flags, "--catalog");
  if (
    catalog !== "" &&
    (catalog.split("/").includes("..") || resolve(env.cwd, catalog) !== skillFile("catalog.yaml"))
  )
    deferNow("escalation catalog override");
  return { env, flags };
}

/** The refusals that need the bundled catalog; anything that passes them is a decision. */
export function catalogRefusal(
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
