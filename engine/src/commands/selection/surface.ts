import { existsSync, lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { preference, type Policy, type YamlMap } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { checkoutRoot, parseJson, readAssets, readPolicy } from "./io.ts";
import { SURFACE } from "./policy-fields.ts";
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
  on_other_repo: true,
  min_phases: 3,
  min_children: 4,
  min_hours: 4,
};
const digits = "[0-9](?:_?[0-9])*";
const nonAsciiRepo = pythonRegex(String.raw`[^\x20-\x7e]`);
const asciiRepo = pythonRegex(String.raw`^[A-Za-z0-9_.-]+$`);
// Python `float()` text, ASCII only; other text is an argparse error that Python words.
const float = pythonRegex(
  String.raw`^ *[+-]?(?:(?:${digits}(?:\.(?:${digits})?)?|\.${digits})(?:[eE][+-]?${digits})?|[iI][nN][fF](?:[iI][nN][iI][tT][yY])?|[nN][aA][nN]) *$`,
);
/** The known `Surface` options, or `null` when Python calls the field invalid. */
function surfacePolicy(raw: string): Map<string, number | boolean> | null {
  const value = parseJson(raw);
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  if (Object.hasOwn(value, "\0float")) deferNow("float Surface");
  const options = new Map<string, number | boolean>();
  for (const [key, item] of Object.entries(value)) {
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
function hoursFrom(expected: string): number {
  if (!float.test(expected)) deferNow("expected hours need argparse");
  return Number(expected.trim().replaceAll("_", ""));
}

/** The policy and its `Surface` options, `null` when Python asks to repair them. */
function surfaceSettings(cwd: string): [Policy, Map<string, number | boolean> | null] {
  const policy = readPolicy(checkoutRoot(cwd), () => [], true);
  const unreadable = policy.errors.some((error) => error.startsWith("cannot read "));
  const broken = unreadable || policy.invalidFields.has("Surface");
  return [policy, broken ? null : surfacePolicy(policy.fields.get("Surface") ?? "{}")];
}

/** ASCII names are the bounded subset that matches Python's repository validation. */
function validRepo(repo: string): boolean {
  return asciiRepo.test(repo) && repo !== "." && repo !== "..";
}

function otherRepository(repo: string | true | undefined, prefs: YamlMap, policy: Policy): boolean {
  if (typeof repo !== "string") return false;
  if (preference(prefs, "ledger.repo_aliases") !== undefined)
    deferNow("repository aliases need identity resolution");
  const current = policy.fields.get("Repo-name");
  if (current === undefined || policy.invalidFields.has("Repo-name") || !validRepo(current))
    deferNow("repository identity needs inference");
  return repo.toLowerCase() !== current.toLowerCase();
}

function surfaceResult(
  rule: string,
  assets: string,
  prefs: YamlMap,
  policy: Policy,
  approved: boolean,
): SelectionResult {
  const conversation = RULES.includes(rule);
  const [mode, role] = conversation ? ["conversation", "orchestrator"] : ["subagent", "worker"];
  const head = [`surface: ${mode}`, `role: ${role}`, `rule: ${rule}`];
  const ledger = join(dirname(assets), "ledger.jsonl");
  if (lstatSync(ledger, { throwIfNoEntry: false })?.isSymbolicLink() === true)
    deferNow("ledger symlink needs gate index resolution");
  if (existsSync(`${ledger}.gates.json`))
    deferNow("a gate index exists; recording it needs the ledger writer");
  if (!conversation) return handled(0, [...head, action("delegate as subagent")]);
  const allowed =
    preference(prefs, "new_conversations") === "allow" &&
    (policy.fields.get("Conversations") ?? "allow") === "allow" &&
    !policy.invalidFields.has("Conversations");
  if (!approved && !allowed) return deferNow("holding records a ledger row");
  return handled(0, [
    ...head,
    action("launch orchestrator conversation via orch.py launch <spec>"),
  ]);
}

/** `orch.py surface`. Holding and existing gate state defer to the ledger writer. */
export function runSurface(argv: readonly string[], env: SelectionEnv): SelectionResult {
  return guarded(() => {
    const flags = readFlags(
      argv,
      ["--phases", "--children", "--expected-hours", "--assets", "--repo"],
      ["--stacked", "--owner-steers", "--no-conversations", "--approved", "--full"],
    );
    const names = argv.filter((t) => t.startsWith("--")).map((t) => t.split("=", 1).join(""));
    if (new Set(names).size !== names.length) deferNow("repeated flag");
    // An empty `--flag=` value is an argparse error, so only an omitted flag takes the default.
    const given = (name: string) => String(flags.get(name) ?? "0");
    const phases = wholeNumber(given("--phases"));
    const children = wholeNumber(given("--children"));
    const expected = given("--expected-hours");
    const expectedHours = hoursFrom(expected);
    if (phases < 0 || children < 0 || !(expectedHours >= 0 && expectedHours < Infinity))
      return handled(1, [action("pass non-negative counts and finite expected hours")]);
    const repo = flags.get("--repo");
    if (typeof repo === "string") {
      if (nonAsciiRepo.test(repo)) deferNow("non-ASCII repository name");
      if (!validRepo(repo))
        return handled(1, [action("pass a canonical repository name or alias with --repo")]);
    }
    const assets = resolve(env.cwd, flagText(flags, "--assets", env.assetsPath));
    const prefs = readAssets(assets);
    if (prefs.has("harnesses")) deferNow("harness preference overlays");
    const [policy, project] = surfaceSettings(env.cwd);
    if (project === null)
      return handled(1, [action("repair the repository's surface policy and rerun surface")]);
    const otherRepo = otherRepository(repo, prefs, policy);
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
    return surfaceResult(rule, assets, prefs, policy, flags.has("--approved"));
  });
}
