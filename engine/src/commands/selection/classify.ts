import { preference, strip, type YamlMap } from "../../core/entry.ts";
import { effectivePreferences } from "../../host/harness-view.ts";
import type { HostInput } from "../../host/types.ts";
import { pyJoin } from "../shared/paths.ts";
import { readAssets } from "./io.ts";
import {
  action,
  deferNow,
  flagText,
  guardedUtf8,
  handled,
  readFlags,
  wholeNumber,
  type SelectionResult,
} from "./types.ts";

const KEYS = ["size", "uncertainty", "deps", "consequences", "verification", "coordination"];
const usage = (message: string): SelectionResult =>
  handled(2, [], `usage: orch.py classify [options]\norch.py classify: error: ${message}\n`);

function orchestratorTier(assets: YamlMap, coordination: number): string {
  const tiers = preference(assets, "orchestrator.tiers");
  let tier = ["T1", "T2", "T3"][coordination] ?? "";
  if (!(tiers instanceof Map)) return tier;
  tiers.forEach((value, key) => {
    const named = typeof value === "string" && ["T1", "T2", "T3", "T4"].includes(value);
    if (named && strip(key) === String(coordination)) tier = value;
  });
  return tier;
}

/** `orch.py classify`: rubric scores to complexity, risk and orchestrator tier. */
export function runClassify(argv: readonly string[], env: HostInput): SelectionResult {
  return guardedUtf8(env, () => {
    const flags = readFlags(argv, [...KEYS.map((key) => "--" + key), "--assets"], ["--full"]);
    const score = new Map<string, number>();
    for (const key of KEYS) {
      const given = flags.get("--" + key);
      if (typeof given !== "string") continue;
      score.set(key, wholeNumber(given));
      if (![0, 1, 2].includes(score.get(key) ?? -1))
        return usage(`argument --${key}: invalid choice: ${given}; valid values: 0|1|2`);
    }
    const missing = KEYS.filter((key) => !score.has(key)).map((key) => "--" + key);
    if (missing.length > 0)
      return usage(`the following arguments are required: ${missing.join(", ")}`);
    const [
      size = 0,
      uncertainty = 0,
      deps = 0,
      consequences = 0,
      verification = 0,
      coordination = 0,
    ] = KEYS.map((key) => score.get(key) ?? 0);
    const total = size + uncertainty + deps + verification;
    const complexity =
      total <= 1 ? "trivial" : total <= 3 ? "standard" : total <= 6 ? "hard" : "frontier";
    const risk = ["low", "medium", "high"][consequences] ?? "high";
    const assets = readAssets(pyJoin(env.cwd, flagText(flags, "--assets", env.assetsPath)));
    const overlays = assets.get("harnesses");
    if (overlays !== undefined && !(overlays instanceof Map))
      deferNow("harness preference overlays");
    const tier = orchestratorTier(effectivePreferences(assets, env), coordination);
    return handled(0, [
      `complexity: ${complexity} (size ${size} + uncertainty ${uncertainty} + deps ${deps} + verification ${verification} = ${total})`,
      `risk: ${risk} (consequences ${consequences})`,
      `orchestrator: ${tier} (coordination ${coordination})`,
      `rubric: ${KEYS.map((key) => `${key}=${score.get(key)}`).join(",")}`,
      action(
        `select --complexity ${complexity} --risk ${risk} for workers and select --role orchestrator --coordination ${coordination} for the orchestrator; pass --rubric <rubric> to log`,
      ),
    ]);
  });
}
