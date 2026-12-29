// The values of a friction row Python corrects instead of refusing outright: `--category` is
// casefolded and aliased, a bad `--severity` falls back to the default with the active scale.
import { text, type Flags } from "../../commands-ledger/argv.ts";
import { severityText } from "../selection/severity.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { runKey } from "../shared/run-id.ts";
import type { LedgerMutationEnv } from "./common.ts";
import { frictionDefault, type LogAssets } from "./log-assets.ts";
import { CATEGORIES, closestMatch } from "./log-refusals.ts";
import { checkoutPolicy, logCheckoutRepo, toplevel, type Where } from "./log-repo.ts";

const SEVERITIES = ["P0", "P1", "P2", "P3"];
const ALIASES: Readonly<Record<string, string>> = { instructions: "agents-md" };

/** `--category` as Python reads it: casefolded, then its alias. */
function categoryOf(flags: Flags): string {
  const given = text(flags, "--category").toLowerCase();
  return Object.hasOwn(ALIASES, given) ? (ALIASES[given] as string) : given;
}

function refuseCategory(given: string): CommandResult {
  const match = closestMatch(given, [...CATEGORIES, ...Object.keys(ALIASES)]);
  const fix =
    match === undefined
      ? "rerun log with one of the listed --category values"
      : `rerun log with --category ${ALIASES[match] ?? match}`;
  return handled(1, [`category: ${CATEGORIES.join(", ")}`, `action: ${fix}`]);
}

/** The message Python prints for a `--severity` it replaces with the default. */
function badSeverity(env: LedgerMutationEnv, assets: LogAssets): string {
  const at = { cwd: env.cwd, assetsPath: env.assetsPath, env: env.env };
  const lines = severityText(assets.assets, assets.text, at);
  return ["invalid --severity; accepted values: P0 through P3; active scale:", ...lines].join("\n");
}

function policyDefaults(
  flags: Flags,
  checkout: Where | undefined,
  repo: string,
  assets: LogAssets,
): Readonly<Record<string, string>> {
  if (checkout === undefined) return {};
  const explicit = flags.has("--repo-dir");
  if (explicit && logCheckoutRepo(checkout, assets.repoKey) !== repo) return {};
  const policy = checkoutPolicy(checkout);
  const raw = policy.fields.get("Ledger");
  if (policy.invalidFields.has("Ledger")) deferNow("friction defaults come from policy");
  if (raw === undefined) return {};
  // Without `--repo-dir` Python derives the repository from the top level. Only a policy makes it
  // matter, and deriving it can defer.
  if (!explicit) {
    const root = { ...checkout, cwd: toplevel(checkout) ?? checkout.cwd };
    if (logCheckoutRepo(root, assets.repoKey) !== repo) return {};
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    deferNow("friction defaults come from policy");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value))
    deferNow("friction defaults come from policy");
  const defaults: Record<string, string> = {};
  for (const [key, option] of Object.entries(value)) {
    const choices =
      key === "friction_default_category"
        ? CATEGORIES
        : key === "friction_default_severity"
          ? SEVERITIES
          : [];
    if (typeof option !== "string" || !choices.includes(option))
      deferNow("friction defaults come from policy");
    defaults[key] = option;
  }
  return defaults;
}

/** The category and severity of a friction row, and the notes Python prints when it picked one. */
export function classify(
  flags: Flags,
  env: LedgerMutationEnv,
  assets: LogAssets,
  checkout: Where | undefined,
  repo: string,
): { category: string; severity: string; notes: string[] } {
  const notes: string[] = [];
  const defaults: string[] = [];
  const givenCategory = categoryOf(flags);
  let severity = text(flags, "--severity");
  const validSeverity = SEVERITIES.includes(severity);
  const overrides =
    givenCategory !== "" && validSeverity ? {} : policyDefaults(flags, checkout, repo, assets);
  const pick = (key: "category" | "severity", choices: readonly string[]): string => {
    const chosen =
      overrides[`friction_default_${key}`] ?? frictionDefault(assets.assets, key, choices);
    defaults.push(`--${key} ${chosen}`);
    return chosen;
  };
  const category = givenCategory || pick("category", CATEGORIES);
  if (!validSeverity) {
    if (severity !== "") notes.push(badSeverity(env, assets));
    severity = pick("severity", SEVERITIES);
  }
  if (defaults.length === 0) return { category, severity, notes };
  notes.push(`note: used friction defaults for missing or invalid flags: ${defaults.join(", ")}`);
  return { category, severity, notes };
}

/** `_runs.key` keeps the raw spelling of a valid turn id; Python drops any other silently. */
export function runField(flags: Flags): { run_id?: string } {
  const run = runKey(text(flags, "--run-id"));
  return run === undefined ? {} : { run_id: run };
}

/** The refusal of a `--category` Python does not know, or nothing. */
export function categoryRefusal(flags: Flags): CommandResult | undefined {
  const given = categoryOf(flags);
  return given === "" || CATEGORIES.includes(given) ? undefined : refuseCategory(given);
}
