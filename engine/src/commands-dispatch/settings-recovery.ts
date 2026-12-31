import { pyDumpsCompact } from "../commands/landing/forge/executable.ts";
import type { PyJson } from "../commands/landing/forge/py-json.ts";
import { runKey } from "../commands/shared/run-id.ts";
import type { YamlMap } from "../core/entry.ts";
import type { Catalog } from "../reviewer-selection/catalog.ts";
import { effortEdit } from "./settings-effort.ts";
import { canonicalPool, effortKey, efforts, tierKey, type fields } from "./settings-normalize.ts";

export type Selection = Record<(typeof fields)[number], string>;
export type SettingsScope = {
  assets: YamlMap;
  catalog: Catalog;
  aliasHarness: string | undefined;
};

function resumedRecovery(
  { assets, catalog, aliasHarness }: SettingsScope,
  { provider, model, effort, service_tier }: Selection,
  worker: string | undefined,
  denied: boolean,
): string {
  if (denied)
    return "rerun select before reconfiguring the same thread; then rerun dispatch-check with fresh evidence";
  let command = "reconfigure the same thread using the harness model controls";
  if (
    aliasHarness === "t3" &&
    worker !== undefined &&
    worker.length <= 120 &&
    runKey(worker) !== undefined
  ) {
    const [canonical, pool] = canonicalPool(assets, provider, aliasHarness);
    const named = { id: provider, canonical, pool };
    const key = effortKey(named);
    const speed =
      key === undefined
        ? undefined
        : (tierKey(named, catalog) ??
          (provider.startsWith("codex") || service_tier === "fast" ? "serviceTier" : undefined));
    if (key !== undefined && speed !== undefined) {
      const payload = pyDumpsCompact(
        new Map<string, PyJson>([
          ["threadId", worker],
          [
            "modelSelection",
            new Map<string, PyJson>([
              ["instanceId", provider],
              ["model", model],
              [
                "options",
                [
                  new Map<string, PyJson>([
                    ["id", key],
                    ["value", effort],
                  ]),
                  new Map<string, PyJson>([
                    ["id", speed],
                    ["value", speed === "fastMode" ? service_tier === "fast" : service_tier],
                  ]),
                ],
              ],
            ]),
          ],
        ]),
      );
      if (payload.length <= 240) command = "call t3_thread_configure " + payload;
    }
  }
  return command + "; then rerun dispatch-check with fresh evidence";
}

export function recoveryFor(
  scope: SettingsScope,
  expected: Selection,
  input: {
    target: Selection;
    observedEffort: string;
    observedWorker: string | undefined;
    path: string;
    candidates: unknown;
    mismatches: readonly string[];
    resumed: boolean;
    denied: boolean;
  },
): { decision: string; effortChange: string | undefined } {
  const { target, observedEffort, observedWorker, path, candidates, mismatches, resumed, denied } =
    input;
  const effort = efforts.indexOf(observedEffort);
  const effortChange =
    effort >= 0 &&
    effort < efforts.indexOf(expected.effort) &&
    mismatches.length === 1 &&
    mismatches[0] === "effort"
      ? effortEdit(scope, expected, observedEffort, path, candidates)
      : undefined;
  const stop = "stop the worker using the harness cancellation control; confirm it stopped";
  const decision = resumed
    ? resumedRecovery(scope, target, observedWorker, denied)
    : effortChange === undefined
      ? stop + ", then rerun select and redispatch"
      : stop + "; " + effortChange;
  return { decision, effortChange };
}
