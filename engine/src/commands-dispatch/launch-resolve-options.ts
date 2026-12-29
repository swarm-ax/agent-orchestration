// Pure rubric classification, harness resolution, effort option keys, T3 selection options, and
// offer validation for `orch launch` (LN-2, #618). Never reads or writes host state.
import { badPairs } from "../commands-routing/inputs.ts";
import type { SelectHost } from "../commands-routing/select-host.ts";
import { PyFloat, type PyObject } from "../commands/landing/forge/py-json.ts";
import { providerQuirk, UNPROVEN } from "../host/quirks.ts";
import { pools, providerConfig, type Catalog } from "../reviewer-selection/entry.ts";
import type { LaunchRubric } from "./launch-spec.ts";
import { pyStrip } from "./pycompat.ts";
import { deferNow } from "./result.ts";

type YamlMap = SelectHost["assets"];
export type SelectionOption = { id: string; value: string | boolean };
export type RubricInfo = {
  complexity: "trivial" | "standard" | "hard" | "frontier";
  risk: "low" | "medium" | "high";
  orchTier: string;
  total: number;
  rubricStr: string;
};

const RUBRIC_KEYS = [
  "size",
  "uncertainty",
  "deps",
  "consequences",
  "verification",
  "coordination",
] as const;
const EFFORT_KEYS = [
  ["claudeAgent", "effort"],
  ["codex", "reasoningEffort"],
  ["antigravity", "thought_level"],
] as const;
const ORCH_TIERS = ["T1", "T2", "T3"] as const;
export const COMPLEXITIES = ["trivial", "standard", "hard", "frontier"] as const;
const RISKS = ["low", "medium", "high"] as const;

/** Pure rubric math matching `orch_dispatch_orchestrator._classify_rubric`. */
export function classifyRubric(rubric: LaunchRubric, assets?: YamlMap): RubricInfo {
  const prefs = assets?.get("preferences");
  if (prefs instanceof Map && prefs.get("orchestrator") !== undefined)
    deferNow("orchestrator preferences");
  const total = rubric.size + rubric.uncertainty + rubric.deps + rubric.verification;
  const complexity =
    total <= 1
      ? COMPLEXITIES[0]
      : total <= 3
        ? COMPLEXITIES[1]
        : total <= 6
          ? COMPLEXITIES[2]
          : COMPLEXITIES[3];
  const risk = RISKS[rubric.consequences] ?? deferNow("invalid consequences score");
  const orchTier = ORCH_TIERS[rubric.coordination] ?? deferNow("invalid coordination");
  return {
    complexity,
    risk,
    orchTier,
    total,
    rubricStr: RUBRIC_KEYS.map((k) => `${k}=${rubric[k]}`).join(","),
  };
}

/** Resolve effective harness verbatim (do not trim `--harness`, matching Python). */
export function resolveLaunchHarness(
  cliHarness: string | undefined,
  specHarness: string,
): { harness: string; isCodex: boolean } {
  const harness =
    (cliHarness !== undefined && cliHarness !== "" ? cliHarness : pyStrip(specHarness)) || "t3";
  return { harness, isCodex: harness === "codex" };
}

const poolRow = (assets: YamlMap, provider: string): YamlMap | undefined =>
  Array.isArray(assets.get("providers")) ? providerConfig(pools(assets), provider) : undefined;

/** Effort option key matching `orch_dispatch_launch._effort_option_key`. */
export function effortOptionKey(assets: YamlMap, provider: string): string | undefined {
  const pool = poolRow(assets, provider);
  const configured = pool?.get("effort_key");
  if (typeof configured === "string" && pyStrip(configured) !== "") return pyStrip(configured);
  const id = typeof pool?.get("id") === "string" ? (pool.get("id") as string) : "";
  return EFFORT_KEYS.find(([pfx]) => provider.startsWith(pfx) || id.startsWith(pfx))?.[1];
}

/** T3 selection options matching `orch_dispatch_launch._t3_selection_options` via catalog quirks. */
export function t3SelectionOptions(
  catalog: Catalog,
  assets: YamlMap,
  provider: string,
  effortKey: string,
  effort: string,
  tier: string,
): SelectionOption[] {
  const pool = poolRow(assets, provider);
  const canonical = typeof pool?.get("id") === "string" ? (pool.get("id") as string) : provider;
  const configured = providerQuirk(catalog, pool, provider, canonical, "t3_tier_option");
  if (
    configured === UNPROVEN ||
    (configured !== undefined && configured !== null && typeof configured !== "string")
  )
    deferNow("provider quirk t3_tier_option");
  let tierKey = typeof configured === "string" && configured !== "" ? configured : undefined;
  if (tierKey === undefined && (provider.startsWith("codex") || tier === "fast"))
    tierKey = "serviceTier";
  const options: SelectionOption[] = [{ id: effortKey, value: effort }];
  if (tierKey !== undefined)
    options.push({ id: tierKey, value: tierKey === "fastMode" ? tier === "fast" : tier });
  return options;
}

const hasControlChar = (text: string): boolean => {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
};

const showBadOffer = (entry: string): string =>
  hasControlChar(entry) ? `'${JSON.stringify(entry).slice(1, -1)}'` : entry;

/** Strip and validate raw CLI or spec offers; rejects control characters without banning Unicode. */
export function validateRawOffers(
  cliAvailable: string | undefined,
  specAvailable: readonly string[],
): string[] | { errors: string[] } {
  const raw = (cliAvailable !== undefined ? cliAvailable.split(",") : specAvailable)
    .map((e) => pyStrip(e))
    .filter((e) => e !== "");
  const invalid = raw.filter(hasControlChar);
  const bad = invalid.length > 0 ? invalid : badPairs(raw);
  if (raw.length > 0 && bad.length > 0) {
    return {
      errors: [
        `error: available: malformed provider:model entries: ${bad.map(showBadOffer).join(", ")}`,
      ],
    };
  }
  if (raw.length === 0) deferNow("available offers need validation");
  return raw;
}

/** The `capability` of one `score_breakdown` entry. */
export function capabilityOf(scores: PyObject | undefined): number {
  const score = scores?.get("capability");
  if (score instanceof PyFloat) return score.value;
  return typeof score === "number" ? score : deferNow("reviewer score needs Python");
}
