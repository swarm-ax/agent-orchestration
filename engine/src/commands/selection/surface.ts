import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { preference, type YamlMap } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { checkoutRoot, parseSurface, readAssets, readPolicy } from "./io.ts";
import {
  action,
  deferNow,
  flagText,
  guarded,
  handled,
  readFlags,
  wholeNumber,
  type SelectionEnv,
  type SelectionResult,
} from "./types.ts";

const RULES = ["owner-steers", "other-repo", "stacked", "phases", "children", "hours"];
const DEFAULTS = {
  on_owner_steers: true,
  on_stacked: true,
  min_phases: 3,
  min_children: 4,
  min_hours: 4,
};
const hours = pythonRegex(String.raw`^-?[0-9]+(\.[0-9]+)?$`);

/** Policy `Surface` wins over a valid assets value, which wins over the default. */
function option(
  prefs: YamlMap,
  project: Map<string, number | boolean>,
  key: keyof typeof DEFAULTS,
): number | boolean {
  const fallback = DEFAULTS[key];
  const value = preference(prefs, "surface.orchestrator_" + key);
  const valid =
    typeof fallback === "boolean"
      ? typeof value === "boolean"
      : typeof value === "number" &&
        Number.isSafeInteger(value) &&
        value > 0 &&
        value <= 2 ** 31 - 1;
  return project.get("orchestrator_" + key) ?? (valid ? (value as number | boolean) : fallback);
}

/** `orch.py surface`. Holding records a ledger row, so that outcome (and `--repo`) defers. */
export function runSurface(argv: readonly string[], env: SelectionEnv): SelectionResult {
  return guarded(() => {
    const flags = readFlags(
      argv,
      ["--phases", "--children", "--expected-hours", "--assets"],
      ["--stacked", "--owner-steers", "--no-conversations", "--approved", "--full"],
    );
    // An empty `--flag=` value is an argparse error, so only an omitted flag takes the default.
    const given = (name: string) => String(flags.get(name) ?? "0");
    const phases = wholeNumber(given("--phases"));
    const children = wholeNumber(given("--children"));
    const expected = given("--expected-hours");
    if (!hours.test(expected)) deferNow("expected hours need Python float parsing");
    if (phases < 0 || children < 0 || Number(expected) < 0)
      return handled(1, [action("pass non-negative counts and finite expected hours")]);
    const assets = resolve(env.cwd, flagText(flags, "--assets", env.assetsPath));
    const prefs = readAssets(assets);
    const policy = readPolicy(checkoutRoot(env.cwd), () => [], true);
    if (policy.warnings.length + policy.errors.length > 0) deferNow("policy diagnostics");
    const project =
      parseSurface(policy.fields.get("Surface") ?? "{}") ?? deferNow("invalid Surface");
    const at = (key: keyof typeof DEFAULTS) => option(prefs, project, key);
    const fires = [
      flags.has("--owner-steers") && at("on_owner_steers") === true,
      false,
      flags.has("--stacked") && at("on_stacked") === true,
      phases >= Number(at("min_phases")),
      children >= Number(at("min_children")),
      Number(expected) >= Number(at("min_hours")),
    ];
    const rule = flags.has("--no-conversations")
      ? "harness"
      : (RULES[fires.indexOf(true)] ?? "bounded-work");
    const conversation = RULES.includes(rule);
    const [mode, role] = conversation ? ["conversation", "orchestrator"] : ["subagent", "worker"];
    const head = [`surface: ${mode}`, `role: ${role}`, `rule: ${rule}`];
    if (existsSync(join(dirname(assets), "ledger.jsonl.gates.json")))
      deferNow("a gate index exists; recording it needs the ledger writer");
    if (!conversation) return handled(0, [...head, action("delegate as subagent")]);
    const allowed =
      preference(prefs, "new_conversations") === "allow" &&
      (policy.fields.get("Conversations") ?? "allow") === "allow";
    if (!flags.has("--approved") && !allowed) return deferNow("holding records a ledger row");
    return handled(0, [
      ...head,
      action("launch orchestrator conversation via orch.py launch <spec>"),
    ]);
  });
}
