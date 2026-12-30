import { isAscii } from "../commands/review/node-round-adapters.ts";
// `orch_assets._orchestrator_prefs`: `preferences.orchestrator` with safe defaults and clamping.
import { preference } from "../core/entry.ts";
import { strip, type YamlMap } from "../core/yaml.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow } from "./types.ts";

const TIER_NAMES = ["T1", "T2", "T3", "T4"];
const EFFORTS = ["none", "low", "medium", "high"];

export type OrchestratorPrefs = {
  tiers: readonly string[];
  maxEffort: string;
  defaults: ReadonlyMap<string, string>;
  maxEscalations: number;
  ladder: "auto" | readonly unknown[];
  unflaggedFindings: number;
  notes: string[];
};

const plainText = pythonRegex(String.raw`^[A-Za-z0-9_ .-]*\Z`);

/** `repr` of an invalid effort; only plain text is known to print alike. */
const quoted = (value: unknown): string =>
  typeof value === "string" && plainText.test(value)
    ? `'${value}'`
    : deferNow("orchestrator preference text");

const tierIndex = (key: unknown): number | undefined => {
  const text = typeof key === "number" ? String(key) : typeof key === "string" ? strip(key) : "";
  return ["0", "1", "2"].includes(text) ? Number(text) : undefined;
};

type Read = (key: string) => unknown;

function preferredTiers(read: Read): string[] {
  const tiers = ["T1", "T2", "T3"];
  const configuredTiers = read("tiers");
  if (configuredTiers instanceof Map)
    for (const [key, value] of Array.from(configuredTiers)) {
      const at = tierIndex(key);
      if (at !== undefined && typeof value === "string" && TIER_NAMES.includes(value))
        tiers[at] = value;
    }
  return tiers;
}

function preferredEfforts(read: Read, maxEffort: string, notes: string[]): Map<string, string> {
  const defaults = new Map<string, string>();
  const configured = read("defaults");
  if (configured instanceof Map)
    for (const [key, value] of Array.from(configured)) {
      if (typeof key !== "string" || !isAscii(key)) deferNow("orchestrator preference key");
      if (strip(key) === "") continue;
      const name = `preferences.orchestrator.defaults[${key}]`;
      if (typeof value !== "string" || !EFFORTS.includes(value))
        notes.push(`${name}: invalid effort ${quoted(value)} -> ignored`);
      else if (EFFORTS.indexOf(value) > EFFORTS.indexOf(maxEffort)) {
        notes.push(
          `${name}: ${quoted(value)} exceeds max_effort ${maxEffort} -> capped at ${maxEffort}`,
        );
        defaults.set(strip(key), maxEffort);
      } else defaults.set(strip(key), value);
    }
  return defaults;
}

export function orchestratorPrefs(assets: YamlMap | undefined): OrchestratorPrefs {
  const read = (key: string): unknown =>
    assets === undefined ? undefined : preference(assets, `orchestrator.${key}`);
  const notes: string[] = [];
  const tiers = preferredTiers(read);
  let maxEffort = "high";
  const effort = read("max_effort") ?? undefined;
  if (effort !== undefined) {
    if (typeof effort === "string" && EFFORTS.includes(effort)) maxEffort = effort;
    else
      notes.push(
        `preferences.orchestrator.max_effort: value ${quoted(effort)} invalid or above high -> capped at high`,
      );
  }
  const defaults = preferredEfforts(read, maxEffort, notes);
  const whole = (value: unknown): value is number => Number.isInteger(value);
  const escalations = read("max_escalations");
  const ladder = read("ladder");
  const unflagged = read("unflagged_findings");
  return {
    tiers,
    maxEffort,
    defaults,
    maxEscalations: whole(escalations) && escalations >= 0 && escalations <= 3 ? escalations : 2,
    ladder: Array.isArray(ladder) && ladder.length > 0 ? ladder : "auto",
    unflaggedFindings: whole(unflagged) && unflagged >= 1 ? unflagged : 3,
    notes,
  };
}
