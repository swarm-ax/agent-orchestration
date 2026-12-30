import { dirname, join } from "node:path";

import { assetsPath, loadAssets } from "../core/assets.ts";
import { contextSignals, prepareContextRefresh, type ContextRefresh } from "./context-refresh.ts";
import { fleetSettings } from "./fleet-settings.ts";
import type { PlanInput } from "./model.ts";
import { readPlans } from "./plans.ts";
import { tickSettings } from "./settings.ts";
import { readBytes } from "./stop-hook-counters.ts";

type Env = NodeJS.ProcessEnv;
type Assets = Parameters<typeof tickSettings>[0];
type Harness = NonNullable<Parameters<typeof contextSignals>[2]>;

export function loadOwnedPlans(
  assetsFile: string,
  assets: Assets,
  env: Env,
  home: string,
  maxChars: number,
  threadId: string,
): { path: string; plan: PlanInput; bytes: Buffer }[] {
  const fleet = fleetSettings(assets, assetsFile, env, home);
  const dirs =
    !("error" in fleet) && fleet.plansDirs.length > 0
      ? fleet.plansDirs
      : [join(dirname(assetsFile), "plans")];
  const plans: { path: string; plan: PlanInput; bytes: Buffer }[] = [];
  for (const dir of dirs) {
    try {
      readPlans(dir, maxChars, home, (plan, path, bytes) => {
        if (plan.owner === threadId) plans.push({ path, plan, bytes });
      });
    } catch {
      // Skip unreadable dirs; fail-open.
    }
  }
  return plans;
}

export function stopRefresh(
  env: Env,
  home: string,
  payload: Record<string, unknown>,
  harness: Harness,
  now: string,
  refusal: string | undefined,
): ContextRefresh | undefined {
  const signals = contextSignals(env, payload, harness);
  const thread = signals.thread;
  if (thread === undefined) return undefined;
  const file = assetsPath(env, home);
  return prepareContextRefresh(
    { assetsPath: file, cwd: process.cwd(), env, home },
    signals,
    () => {
      const loaded = loadAssets(file, readBytes);
      if (!loaded.ok) return [];
      const { maxChars } = tickSettings(loaded.assets);
      return loadOwnedPlans(file, loaded.assets, env, home, maxChars, thread).map(
        ({ path }) => path,
      );
    },
    now,
    () => refusal,
  );
}
