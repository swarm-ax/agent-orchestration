import { resolve } from "node:path";

import { isGitStateEnv, preference, type Policy, type YamlMap } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { aliasRepo, repoAliases } from "../landing/identity.ts";
import { logCheckoutRepo } from "../ledger/log-repo.ts";
import { checkoutRoot, parsePolicyJsonObject, readAssetsPair, readPolicy } from "./io.ts";
import { SURFACE } from "./policy-fields.ts";
import { surfaceGate } from "./surface-gate.ts";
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
const nonAscii = pythonRegex(String.raw`[^\x00-\x7f]`);
const asciiRepo = pythonRegex(String.raw`^[A-Za-z0-9_.-]+$`);
// Python `float()` text, ASCII only; other text is an argparse error that Python words.
const float = pythonRegex(
  String.raw`^ *[+-]?(?:(?:${digits}(?:\.(?:${digits})?)?|\.${digits})(?:[eE][+-]?${digits})?|[iI][nN][fF](?:[iI][nN][iI][tT][yY])?|[nN][aA][nN]) *$`,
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

function surfaceAssets(cwd: string, path: string): string {
  if (
    path.startsWith("~") ||
    path.endsWith("/") ||
    path.endsWith("/.") ||
    path.split("/").includes("..")
  )
    return deferNow("surface assets path needs Python");
  return resolve(cwd, path);
}

function surfaceRoot(env: SelectionEnv): string {
  const gitEnv = env.env ?? process.env;
  if (Object.entries(gitEnv).some(([name, value]) => value !== undefined && isGitStateEnv(name)))
    return deferNow("Git state variables need Python before selecting repository policy");
  return checkoutRoot(env.cwd, gitEnv);
}

/** The policy and its `Surface` options, `null` when Python asks to repair them. */
function surfaceSettings(root: string): [Policy, Map<string, number | boolean> | null] {
  const policy = readPolicy(root, () => [], true);
  const unreadable = policy.errors.some((error) => error.startsWith("cannot read "));
  const broken = unreadable || policy.invalidFields.has("Surface");
  return [policy, broken ? null : parseSurface(policy.fields.get("Surface") ?? "{}")];
}

/** ASCII names are the bounded subset that matches Python's repository validation. */
function validRepo(repo: string): boolean {
  return asciiRepo.test(repo) && repo !== "." && repo !== "..";
}

function foldedAliases(prefs: YamlMap): ReadonlyMap<string, string> {
  const raw = preference(prefs, "ledger.repo_aliases");
  if (raw !== undefined && !(raw instanceof Map)) deferNow("malformed ledger.repo_aliases");
  const folded = new Map<string, string>();
  repoAliases(prefs).forEach((name, alias) => {
    if (nonAscii.test(alias) || nonAscii.test(name)) deferNow("non-ASCII repository alias");
    folded.set(alias.toLowerCase(), name.toLowerCase());
  });
  return folded;
}

function otherRepository(repo: string, current: string | undefined, rawAssets: YamlMap): boolean {
  if (current === undefined) return false;
  const aliases = foldedAliases(rawAssets);
  const resolveRepo = (raw: string): string | null => aliasRepo(raw.toLowerCase(), aliases);
  return resolveRepo(repo) !== resolveRepo(current);
}

function surfaceResult(
  rule: string,
  ask: boolean,
  unknownRepo: boolean,
  notes: string[],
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
    action("launch orchestrator conversation via orch.py launch <spec>"),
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
  const names = argv.filter((t) => t.startsWith("--")).map((t) => t.split("=", 1).join(""));
  if (new Set(names).size !== names.length) deferNow("repeated flag");
  return flags;
}

export function runSurface(argv: readonly string[], env: SelectionEnv): SelectionResult {
  return guarded(() => {
    const flags = surfaceFlags(argv);
    // An empty `--flag=` value is an argparse error, so only an omitted flag takes the default.
    const given = (name: string) => String(flags.get(name) ?? "0");
    const phases = wholeNumber(given("--phases"));
    const children = wholeNumber(given("--children"));
    const expected = given("--expected-hours");
    const expectedHours = hoursFrom(expected);
    if (phases < 0 || children < 0 || !(expectedHours >= 0 && expectedHours < Infinity))
      return handled(1, [action("pass non-negative counts and finite expected hours")]);
    const repo = flagText(flags, "--repo", "");
    if (repo !== "") {
      if (nonAsciiRepo.test(repo)) deferNow("non-ASCII repository name");
      if (!validRepo(repo))
        return handled(1, [action("pass a canonical repository name or alias with --repo")]);
    }
    const assets = surfaceAssets(env.cwd, flagText(flags, "--assets", env.assetsPath));
    const { quoted: prefs, raw: rawPrefs } = readAssetsPair(assets);
    if (prefs.has("harnesses")) deferNow("harness preference overlays");
    const root = surfaceRoot(env);
    const [policy, project] = surfaceSettings(root);
    if (project === null)
      return handled(1, [action("repair the repository's surface policy and rerun surface")]);
    const current =
      repo === ""
        ? undefined
        : logCheckoutRepo(
            { cwd: root, env: env.env ?? process.env },
            (name) => name,
            policy,
            false,
          );
    const otherRepo = otherRepository(repo, current, rawPrefs);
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
    const { ask, notes } = surfaceGate(
      { cwd: env.cwd, assetsPath: assets, env: env.env ?? process.env },
      root,
      rawPrefs,
      policy,
      {
        conversation: RULES.includes(rule),
        triggers: fires,
        approved: flags.has("--approved"),
        repo: repo === "" ? null : repo,
        now: flagText(flags, "--now", ""),
      },
    );
    return surfaceResult(rule, ask, repo !== "" && current === undefined, notes);
  });
}
