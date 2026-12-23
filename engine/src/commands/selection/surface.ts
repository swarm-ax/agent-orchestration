import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { preference, type Policy, type YamlMap } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { checkoutRoot, parseJson, readAssets, readPolicy } from "./io.ts";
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
const digits = "[0-9](?:_?[0-9])*";
// Python `float()` text, ASCII only; other text is an argparse error that Python words.
const float = pythonRegex(
  String.raw`^ *[+-]?(?:(?:${digits}(?:\.(?:${digits})?)?|\.${digits})(?:[eE][+-]?${digits})?|[iI][nN][fF](?:[iI][nN][iI][tT][yY])?|[nN][aA][nN]) *$`,
);
// Tokens argparse still reads as a value although they start with `-`.
const negative = pythonRegex(String.raw`^-(?:\d+|\d*\.\d+)$`);
const COUNTS = ["orchestrator_min_phases", "orchestrator_min_children", "orchestrator_min_hours"];
const FLAGS = [
  "delegate_high_risk",
  "orchestrator_on_stacked",
  "orchestrator_on_other_repo",
  "orchestrator_on_owner_steers",
];

/** The known `Surface` options, or `null` when Python calls the field invalid. */
function surfacePolicy(raw: string): Map<string, number | boolean> | null {
  const value = parseJson(raw);
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const options = new Map<string, number | boolean>();
  for (const [key, item] of Object.entries(value)) {
    const counted = COUNTS.includes(key);
    if (!counted && !FLAGS.includes(key)) continue;
    const count = Number.isInteger(item) && Number(item) > 0 && Number(item) <= 2 ** 31 - 1;
    if (counted ? !count : typeof item !== "boolean") return null;
    options.set(key, item as number | boolean);
  }
  return options;
}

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

/** `--expected-hours` as Python's argparse and `float()` read it. */
function hoursFrom(argv: readonly string[], expected: string): number {
  const next = argv[argv.indexOf("--expected-hours") + 1] ?? "";
  const flagLike =
    argv.includes("--expected-hours") && next.startsWith("-") && !negative.test(next);
  // argparse converts while it parses, so a bad value wins over every later check.
  if (flagLike || !float.test(expected)) deferNow("expected hours need argparse");
  return Number(expected.trim().replaceAll("_", ""));
}

/** The policy and its `Surface` options, `null` when Python asks to repair them. */
function surfaceSettings(cwd: string): [Policy, Map<string, number | boolean> | null] {
  const policy = readPolicy(checkoutRoot(cwd), () => [], true);
  const unreadable = policy.errors.some((error) => error.startsWith("cannot read "));
  const broken = unreadable || policy.invalidFields.has("Surface");
  return [policy, broken ? null : surfacePolicy(policy.fields.get("Surface") ?? "{}")];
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
    const expectedHours = hoursFrom(argv, expected);
    if (phases < 0 || children < 0 || !(expectedHours >= 0 && expectedHours < Infinity))
      return handled(1, [action("pass non-negative counts and finite expected hours")]);
    const assets = resolve(env.cwd, flagText(flags, "--assets", env.assetsPath));
    const prefs = readAssets(assets);
    if (prefs.has("harnesses")) deferNow("harness preference overlays");
    const [policy, project] = surfaceSettings(env.cwd);
    if (project === null)
      return handled(1, [action("repair the repository's surface policy and rerun surface")]);
    const at = (key: keyof typeof DEFAULTS) => option(prefs, project, key);
    const fires = [
      flags.has("--owner-steers") && at("on_owner_steers") === true,
      false,
      flags.has("--stacked") && at("on_stacked") === true,
      phases >= Number(at("min_phases")),
      children >= Number(at("min_children")),
      expectedHours >= Number(at("min_hours")),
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
      (policy.fields.get("Conversations") ?? "allow") === "allow" &&
      !policy.invalidFields.has("Conversations");
    if (!flags.has("--approved") && !allowed) return deferNow("holding records a ledger row");
    return handled(0, [
      ...head,
      action("launch orchestrator conversation via orch.py launch <spec>"),
    ]);
  });
}
