import { resolve } from "node:path";

import { preferenceMap, readPreferences } from "./assets.ts";
import {
  action,
  flagText,
  guarded,
  handled,
  readFlags,
  wholeNumber,
  type SelectionEnv,
  type SelectionResult,
} from "./types.ts";

const KEYS = ["size", "uncertainty", "deps", "consequences", "verification", "coordination"];
const usage = (message: string): SelectionResult =>
  handled(2, [], `usage: orch.py classify [options]\norch.py classify: error: ${message}\n`);

function orchestratorTier(assets: string, coordination: number): string {
  const configured = preferenceMap(readPreferences(assets), "orchestrator.tiers")
    .filter(
      ([key, value]) =>
        key.trim() === String(coordination) && ["T1", "T2", "T3", "T4"].includes(String(value)),
    )
    .at(-1);
  return String(configured?.[1] ?? ["T1", "T2", "T3"][coordination]);
}

/** `orch.py classify`: rubric scores to complexity, risk and orchestrator tier. */
export function runClassify(argv: readonly string[], env: SelectionEnv): SelectionResult {
  return guarded(() => {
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
    const values = KEYS.map((key) => score.get(key) ?? 0) as [
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    const [size, uncertainty, deps, consequences, verification, coordination] = values;
    const total = size + uncertainty + deps + verification;
    const complexity =
      total <= 1 ? "trivial" : total <= 3 ? "standard" : total <= 6 ? "hard" : "frontier";
    const risk = ["low", "medium", "high"][consequences] ?? "high";
    const tier = orchestratorTier(
      resolve(env.cwd, flagText(flags, "--assets", env.assetsPath)),
      coordination,
    );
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
