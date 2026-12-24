// The values of a friction row Python corrects instead of refusing outright: `--category` is
// casefolded and aliased, a bad `--severity` falls back to the default with the active scale.
import { text, type Flags } from "../../commands-ledger/argv.ts";
import { severityText } from "../selection/severity.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { runKey } from "../shared/run-id.ts";
import type { LedgerMutationEnv } from "./common.ts";
import { frictionDefault, type LogAssets } from "./log-assets.ts";
import { CATEGORIES, closestMatch } from "./log-refusals.ts";
import { checkoutPolicy } from "./log-repo.ts";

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

/** The category and severity of a friction row, and the notes Python prints when it picked one. */
export function classify(
  flags: Flags,
  env: LedgerMutationEnv,
  assets: LogAssets,
): { category: string; severity: string; notes: string[] } {
  const notes: string[] = [];
  const defaults: string[] = [];
  const pick = (key: "category" | "severity", choices: readonly string[]): string => {
    const chosen = frictionDefault(assets.assets, key, choices);
    defaults.push(`--${key} ${chosen}`);
    return chosen;
  };
  const category = categoryOf(flags) || pick("category", CATEGORIES);
  let severity = text(flags, "--severity");
  if (!SEVERITIES.includes(severity)) {
    if (severity !== "") notes.push(badSeverity(env, assets));
    severity = pick("severity", SEVERITIES);
  }
  if (defaults.length === 0) return { category, severity, notes };
  const policy = checkoutPolicy(env);
  if (policy.fields.has("Ledger") || policy.invalidFields.has("Ledger"))
    deferNow("friction defaults come from policy");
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
