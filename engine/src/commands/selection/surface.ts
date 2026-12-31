import { isWholeDecimal, preference, type Policy, type YamlMap } from "../../core/entry.ts";
import { asciiDigits } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { validRepoName } from "../landing/identity.ts";
import { logCheckoutRepo } from "../ledger/log-repo.ts";
import { parsePolicyJsonObject, readPolicy } from "./io.ts";
import { SURFACE } from "./policy-fields.ts";
import { surfaceGate } from "./surface-gate.ts";
import { otherRepository, surfaceInputs, surfaceLocation } from "./surface-inputs.ts";
import {
  action,
  orchCommand,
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
  on_other_repo: true,
  min_phases: 3,
  min_children: 4,
  min_hours: 4,
};
const nonAsciiRepo = pythonRegex(String.raw`[^\x20-\x7e]`);
const digits = String.raw`\d(?:_?\d)*`;
// Python float() accepts Unicode decimal digits and surrounding whitespace, except ASCII separators.
const space = String.raw`(?:(?![\x1c-\x1f])\s)*`;
const float = pythonRegex(
  String.raw`^${space}([+-]?(?:(?:${digits}(?:\.(?:${digits})?)?|\.${digits})(?:[eE][+-]?${digits})?|[iI][nN][fF](?:[iI][nN][iI][tT][yY])?|[nN][aA][nN]))${space}\Z`,
);
/** The known `Surface` options, or `null` when Python calls the field invalid. */
function parseSurface(raw: string): Map<string, number | boolean> | null {
  const value = parsePolicyJsonObject(raw);
  if (value === undefined) return null;
  const options = new Map<string, number | boolean>();
  for (const [key, item] of Array.from(value)) {
    if (!Object.hasOwn(SURFACE, key)) continue;
    if (SURFACE[key]?.(item) !== true) return null;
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
  const name = "orchestrator_" + key;
  const preferences = prefs.get("preferences");
  const surface = preferences instanceof Map ? preferences.get("surface") : undefined;
  const value = preference(prefs, "surface." + name);
  const valid =
    typeof fallback === "boolean"
      ? typeof value === "boolean"
      : typeof value === "number" &&
        Number.isSafeInteger(value) &&
        !(surface instanceof Map && isWholeDecimal(surface, name)) &&
        value > 0 &&
        value <= 2 ** 31 - 1;
  return project.get("orchestrator_" + key) ?? (valid ? (value as number | boolean) : fallback);
}

/** `--expected-hours` as Python's argparse and `float()` read it. */
function hoursFrom(expected: string): number | undefined {
  const number = float.exec(expected)?.[1];
  return number === undefined ? undefined : Number(asciiDigits(number).replaceAll("_", ""));
}

/** The policy and its `Surface` options, `null` when Python asks to repair them. */
function surfaceSettings(root: string): [Policy, Map<string, number | boolean> | null] {
  const policy = readPolicy(root, () => [], true);
  const unreadable = policy.errors.some((error) => error.startsWith("cannot read "));
  const broken = unreadable || policy.invalidFields.has("Surface");
  return [policy, broken ? null : parseSurface(policy.fields.get("Surface") ?? "{}")];
}

function surfaceResult(
  rule: string,
  ask: boolean,
  unknownRepo: boolean,
  notes: string[],
  explicit: string | undefined,
): SelectionResult {
  const conversation = RULES.includes(rule);
  const [mode, role] = conversation ? ["conversation", "orchestrator"] : ["subagent", "worker"];
  const head = unknownRepo
    ? ["note: current repository name is unknown; set Repo-name to enable comparison"]
    : [];
  head.push(`surface: ${mode}`, `role: ${role}`, `rule: ${rule}`, ...notes);
  if (!conversation) return handled(0, [...head, action("delegate as subagent")]);
  if (ask) return handled(3, [...head, action(APPROVAL)]);
  return handled(0, [
    ...head,
    action(`launch orchestrator conversation via ${orchCommand(explicit, ["launch"])} <spec>`),
  ]);
}

const APPROVAL =
  "ask the owner to authorize a new orchestrator conversation; then rerun surface with --approved";

function surfaceFlags(argv: readonly string[]): ReturnType<typeof readFlags> {
  const flags = readFlags(
    argv,
    ["--phases", "--children", "--expected-hours", "--assets", "--repo", "--now"],
    ["--stacked", "--owner-steers", "--no-conversations", "--approved", "--full"],
  );
  return flags;
}

export function runSurface(
  argv: readonly string[],
  env: SelectionEnv,
  explicit?: string,
): SelectionResult {
  return guarded(() => {
    const flags = surfaceFlags(argv);
    // An empty `--flag=` value is an argparse error, so only an omitted flag takes the default.
    const given = (name: string) => String(flags.get(name) ?? "0");
    const phases = wholeNumber(given("--phases"));
    const children = wholeNumber(given("--children"));
    const expected = given("--expected-hours");
    const expectedHours = hoursFrom(expected);
    if (expectedHours === undefined)
      return handled(
        2,
        [],
        "error: --expected-hours requires a number\naction: rerun surface with --expected-hours <number>\n",
      );
    if (phases < 0 || children < 0 || !(expectedHours >= 0 && expectedHours < Infinity))
      return handled(1, [action("pass non-negative counts and finite expected hours")]);
    const repo = flagText(flags, "--repo", "");
    if (repo !== "" && !validRepoName(repo)) {
      if (nonAsciiRepo.test(repo))
        return handled(1, [
          "error: invalid repository name or alias",
          action("pass a canonical repository name or alias with --repo"),
        ]);
      return handled(1, [action("pass a canonical repository name or alias with --repo")]);
    }
    const path = flagText(flags, "--assets", env.assetsPath);
    const { scope, root, raw, prefs } = surfaceInputs(env, path);
    const [policy, project] = surfaceSettings(root);
    if (project === null)
      return handled(1, [action("repair the repository's surface policy and rerun surface")]);
    const current =
      repo === "" ? undefined : logCheckoutRepo(surfaceLocation(scope, root), new Map(), policy);
    const otherRepo = otherRepository(repo, current, prefs);
    const at = (key: keyof typeof DEFAULTS) => option(prefs, project, key);
    const fires = [
      flags.has("--owner-steers") && at("on_owner_steers") === true,
      otherRepo && at("on_other_repo") === true,
      flags.has("--stacked") && at("on_stacked") === true,
      phases >= Number(at("min_phases")),
      children >= Number(at("min_children")),
      expectedHours >= Number(at("min_hours")),
    ];
    const rule = flags.has("--no-conversations")
      ? "harness"
      : (RULES[fires.indexOf(true)] ?? "bounded-work");
    const { ask, notes } = surfaceGate(scope, root, raw, prefs, policy, {
      conversation: RULES.includes(rule),
      triggers: fires,
      approved: flags.has("--approved"),
      repo: repo === "" ? null : repo,
      now: flagText(flags, "--now", ""),
    });
    return surfaceResult(rule, ask, repo !== "" && current === undefined, notes, explicit);
  });
}
