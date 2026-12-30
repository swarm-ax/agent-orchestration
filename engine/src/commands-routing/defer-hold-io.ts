// Plan the complete assets edit read-only. The locked transaction only compares and commits bytes.
import { resolve } from "node:path";

import {
  detectHarness,
  effectivePreference,
  resolvePoolIdForHarness,
} from "../commands/assets/followups-actions.ts";
import type { PyObject } from "../commands/assets/followups-read.ts";
import { AssetsTargetError } from "../commands/assets/lock.ts";
import { editAssetsTransaction, resolveAssetsTarget } from "../commands/assets/transaction.ts";
import type { YamlMap } from "../core/yaml.ts";
import { planEdit, prepareHoldGates, type HoldEdit } from "./defer-hold-edit.ts";
import { checkAssetsWrite } from "./defer-write-checks.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

export const isAssetsTargetError = (error: unknown): error is AssetsTargetError =>
  error instanceof AssetsTargetError;

export function prepareResumeFollowup(
  env: RoutingEnv,
  assetsMap: YamlMap | null,
  assetsText: string,
  hold: HoldEdit,
): {
  inPlace: boolean;
  line: string;
  followups: PyObject[];
  assets: { map: YamlMap; text: string };
  commit: () => void;
} {
  const realAssets = resolveAssetsTarget(resolve(env.cwd, env.assetsPath));
  const original = assetsMap ?? new Map();
  const harness = detectHarness(env.env);
  const durability = effectivePreference(original, "daemon.durability", harness);
  if (durability !== undefined && durability !== "off" && durability !== "on")
    deferNow("unmodeled daemon.durability");
  const poolId = hold.poolId ?? ((id) => resolvePoolIdForHarness(original, id, harness));
  const plan = planEdit(hold, original, assetsText, poolId);
  const { followups, ...assets } = prepareHoldGates(plan.text, hold);
  const expected = Buffer.from(assetsText);
  if (plan.edit) checkAssetsWrite(realAssets);
  return {
    inPlace: plan.inPlace,
    line: plan.line,
    followups,
    assets,
    commit: () => {
      if (!plan.edit) return;
      editAssetsTransaction(
        realAssets,
        ({ bytes, exists }) => {
          if (exists !== (assetsMap !== null) || !bytes.equals(expected))
            deferNow("the host changed meanwhile");
          return plan.text === assetsText ? undefined : Buffer.from(plan.text);
        },
        { create: assetsMap === null, argv: hold.argv, durability: durability === "on" },
      );
    },
  };
}
